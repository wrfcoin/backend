import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import {
  DAY_CUTOFF_MARGIN_SECONDS,
  INSERT_DAILY_RELEASE_SQL,
  ONCHAIN_PUBLISH_DELAY_SECONDS,
  UPSERT_CURSOR_SQL,
  aggregateDailyReleases,
  createChainObservationsReader,
  eligibleFinalizedDayBoundary,
  materializeDailyReleasesOnce,
  roundHalfDegree,
  type ChainObservationItem,
  type ChainObservationsPage,
} from '../server/services/weather-daily-release-materializer';
import {
  PUBLISH_GRACE_SECONDS,
  resolveDailyReleaseWriter,
  type Queryable,
  type TransactionRunner,
} from '../server/services/temperature-history';

function obs(overrides: Partial<ChainObservationItem> & { commitId: string; ownerAddress: string }): ChainObservationItem {
  return {
    stationId: `PWS-${overrides.ownerAddress.slice(-4)}`,
    latE1: 468,
    lonE1: -921,
    height: 100,
    blockTimestampMs: Date.parse('2026-10-01T12:00:00Z'),
    observedAtMs: Date.parse('2026-10-01T11:55:00Z'),
    temperatureC: 15.2,
    provenanceClass: 'real',
    hasQuorum: true,
    ...overrides,
  };
}

test('migration 0051_weather_daily_release_cursor is discovered by drizzle and stores only cursor metadata', () => {
  const migrations = readMigrationFiles({ migrationsFolder: path.join(process.cwd(), 'drizzle/migrations') });
  const cursorMigration = migrations.find(m => m.sql.some(sql => /CREATE TABLE IF NOT EXISTS weather_daily_release_cursor/.test(sql)));
  expect(cursorMigration).toBeDefined();
  const raw = readFileSync(path.join(process.cwd(), 'drizzle/migrations/0051_weather_daily_release_cursor.sql'), 'utf8');
  const ddlOnly = raw.split('\n').filter(line => !line.trim().startsWith('--')).join('\n');
  expect(ddlOnly).not.toMatch(/latitude|longitude|owner_address|station_id|temperature/i);
});

test('eligibleFinalizedDayBoundary adds 1h safety margin over the 2h PUBLISH_GRACE_SECONDS cutoff on chain time', () => {
  expect(DAY_CUTOFF_MARGIN_SECONDS).toBe(3600);
  expect(ONCHAIN_PUBLISH_DELAY_SECONDS).toBe(PUBLISH_GRACE_SECONDS + 3600);
  expect(eligibleFinalizedDayBoundary(Date.parse('2026-10-02T01:59:59Z'))).toBe('2026-10-01');
  // At 02:00:00Z and 02:59:59Z day 2026-10-01 is still inside the 1h attestation margin.
  expect(eligibleFinalizedDayBoundary(Date.parse('2026-10-02T02:00:00Z'))).toBe('2026-10-01');
  expect(eligibleFinalizedDayBoundary(Date.parse('2026-10-02T02:59:59Z'))).toBe('2026-10-01');
  // Once settled chain time reaches D_end + 3h (03:00:00Z), day 2026-10-01 becomes eligible.
  expect(eligibleFinalizedDayBoundary(Date.parse('2026-10-02T03:00:00Z'))).toBe('2026-10-02');
});

test('aggregateDailyReleases enforces 5 distinct owner_address (one operator with 5 stations stays suppressed)', () => {
  const sameOwnerFiveStations = Array.from({ length: 10 }, (_, i) =>
    obs({
      commitId: `same-owner-${i}`,
      stationId: `PWS-SYBIL-${i % 5}`,
      ownerAddress: '0x1111111111111111111111111111111111111111',
      temperatureC: 12.3 + i * 0.1,
    }),
  );
  const suppressed = aggregateDailyReleases(sameOwnerFiveStations, '2026-10-02', 500);
  expect(suppressed).toEqual([
    { latE1: 468, lonE1: -921, day: '2026-10-01', minC: null, maxC: null, meanC: null, countBucket: null },
  ]);

  const fiveDistinctOwners = Array.from({ length: 12 }, (_, i) =>
    obs({
      commitId: `distinct-${i}`,
      stationId: `PWS-REAL-${i % 5}`,
      ownerAddress: `0x000000000000000000000000000000000000000${i % 5}`,
      temperatureC: 10.1 + (i % 5) * 2.05,
    }),
  );
  const published = aggregateDailyReleases(fiveDistinctOwners, '2026-10-02', 500);
  expect(published).toHaveLength(1);
  expect(published[0]).toEqual({
    latE1: 468,
    lonE1: -921,
    day: '2026-10-01',
    minC: roundHalfDegree(10.1),
    maxC: roundHalfDegree(10.1 + 4 * 2.05),
    meanC: roundHalfDegree(fiveDistinctOwners.reduce((s, o) => s + o.temperatureC, 0) / 12),
    countBucket: 10,
  });
});

test('aggregateDailyReleases excludes non-real, non-quorum, unfinalized, out-of-range and post-grace readings', () => {
  const owners = ['0x1', '0x2', '0x3', '0x4', '0x5'];
  const good = owners.map((ownerAddress, i) =>
    obs({ commitId: `good-${i}`, ownerAddress, height: 100 + i, temperatureC: 20.0 }),
  );
  const excluded: ChainObservationItem[] = [
    // Synthetic provenance
    obs({ commitId: 'syn', ownerAddress: '0x6', provenanceClass: 'synthetic', temperatureC: 50.0 }),
    // Missing oracle quorum
    obs({ commitId: 'no-quorum', ownerAddress: '0x7', hasQuorum: false, temperatureC: 50.0 }),
    // Height above settledHeight
    obs({ commitId: 'unfinalized', ownerAddress: '0x8', height: 501, temperatureC: 50.0 }),
    // Out-of-bounds temperature
    obs({ commitId: 'too-hot', ownerAddress: '0x9', temperatureC: 61.0 }),
    // Block timestamp past D_end + 2h grace (2026-10-02T02:00:01Z)
    obs({ commitId: 'late-block', ownerAddress: '0xa', blockTimestampMs: Date.parse('2026-10-02T02:00:01Z'), temperatureC: 50.0 }),
    // Day not yet eligible (2026-10-02 >= boundary 2026-10-02)
    obs({ commitId: 'today', ownerAddress: '0xb', observedAtMs: Date.parse('2026-10-02T00:10:00Z'), blockTimestampMs: Date.parse('2026-10-02T00:11:00Z'), temperatureC: 50.0 }),
  ];

  const rows = aggregateDailyReleases([...good, ...excluded], '2026-10-02', 500);
  expect(rows).toEqual([
    { latE1: 468, lonE1: -921, day: '2026-10-01', minC: 20, maxC: 20, meanC: 20, countBucket: 0 },
  ]);
});

test('materializeDailyReleasesOnce writes immutable releases, preserves midnight overlap cursor, and never drops next-day readings', async () => {
  let cursorRow = { last_settled_height: '0', last_materialized_day: null as string | null };
  const releaseTable = new Map<string, unknown[]>();
  const executedSql: string[] = [];

  const run: TransactionRunner = async <T>(cb: (tx: Queryable) => Promise<T>): Promise<T> => {
    const tx: Queryable = {
      execute: async (sql: string, params: unknown[] = []) => {
        executedSql.push(sql);
        if (sql.includes('FROM weather_daily_release_cursor')) {
          return { rows: [cursorRow] };
        }
        if (sql === INSERT_DAILY_RELEASE_SQL) {
          const key = `${params[0]}:${params[1]}:${params[2]}`;
          if (!releaseTable.has(key)) releaseTable.set(key, params);
          return { rows: [] };
        }
        if (sql === UPSERT_CURSOR_SQL) {
          cursorRow = {
            last_settled_height: String(params[0]),
            last_materialized_day: (params[1] as string | null) ?? cursorRow.last_materialized_day,
          };
          return { rows: [] };
        }
        return { rows: [] };
      },
    };
    return cb(tx);
  };

  const owners = ['0x1', '0x2', '0x3', '0x4', '0x5'];
  const day1Items = owners.map((ownerAddress, i) =>
    obs({
      commitId: `d1-${i}`,
      ownerAddress,
      height: 10 + i,
      observedAtMs: Date.parse('2026-10-01T23:50:00Z'),
      blockTimestampMs: Date.parse('2026-10-01T23:55:00Z'),
      temperatureC: 18.0 + i * 0.5,
    }),
  );
  // Late day-1 reading arriving inside the 2h grace window (2026-10-02T01:30Z) at height 21.
  const day1GraceItem = obs({
    commitId: 'd1-grace',
    ownerAddress: '0x1',
    height: 21,
    observedAtMs: Date.parse('2026-10-01T23:59:00Z'),
    blockTimestampMs: Date.parse('2026-10-02T01:30:00Z'),
    temperatureC: 25.0,
  });
  // Early day-2 reading at height 20 (2026-10-02T00:05Z) — NOT eligible yet on pass 1!
  const day2EarlyItems = owners.map((ownerAddress, i) =>
    obs({
      commitId: `d2-${i}`,
      ownerAddress,
      height: 20 + i,
      observedAtMs: Date.parse('2026-10-02T00:05:00Z'),
      blockTimestampMs: Date.parse('2026-10-02T00:10:00Z'),
      temperatureC: 11.0,
    }),
  );

  // Pass 0: settled at 2026-10-02T02:30Z (past 2h grace, still inside 1h safety margin):
  // day 1 MUST NOT be materialized yet, and cursor must stay at 0 so nothing is skipped.
  const pass1Items = [...day1Items, day2EarlyItems[0], day1GraceItem];
  const pass0 = await materializeDailyReleasesOnce({
    run,
    reader: async ({ after }): Promise<ChainObservationsPage> => ({
      items: pass1Items.filter(item => item.height > after),
      nextAfter: 25,
      nextOffset: 0,
      hasMore: false,
      chainHeight: 30,
      settledHeight: 25,
      settledBlockTimestampMs: Date.parse('2026-10-02T02:30:00Z'),
    }),
  });
  expect(pass0.daysMaterialized).toBe(0);
  expect(pass0.cellsWritten).toBe(0);
  // Cursor may advance past empty blocks 1..9, but must stop before day-1's
  // earliest observation at height 10 so pass 1 re-reads all day-1 rows.
  expect(pass0.cursorHeight).toBe(9);
  expect(releaseTable.size).toBe(0);

  // Pass 1: settled at 2026-10-02T03:05Z (past 2h grace + 1h margin: day 1 eligible, day 2 NOT eligible yet).
  const pass1 = await materializeDailyReleasesOnce({
    run,
    reader: async ({ after }): Promise<ChainObservationsPage> => ({
      items: pass1Items.filter(item => item.height > after),
      nextAfter: 25,
      nextOffset: 0,
      hasMore: false,
      chainHeight: 30,
      settledHeight: 25,
      settledBlockTimestampMs: Date.parse('2026-10-02T03:05:00Z'),
    }),
  });

  expect(pass1.daysMaterialized).toBe(1);
  expect(pass1.publishedCells).toBe(1);
  expect(pass1.suppressedCells).toBe(0);
  // Cursor stopped at height 19 (just before height 20's day-2 observation),
  // so pass 2 will re-read height 20 and never drop day-2's early observation.
  expect(pass1.cursorHeight).toBe(19);
  expect(pass1.lastMaterializedDay).toBe('2026-10-01');
  // Day 1 includes the 25.0 C grace reading!
  expect(releaseTable.get('468:-921:2026-10-01')).toEqual([468, -921, '2026-10-01', 18, 25, 20, 0]);
  expect(executedSql.every(sql => !sql.includes('weather_submissions'))).toBe(true);

  // Pass 2: settled at 2026-10-03T03:05Z (day 2 now eligible). Resumes from after=19!
  let pass2After = -1;
  const pass2 = await materializeDailyReleasesOnce({
    run,
    reader: async ({ after }): Promise<ChainObservationsPage> => {
      pass2After = after;
      return {
        items: [...day2EarlyItems, day1GraceItem].filter(item => item.height > after),
        nextAfter: 40,
        nextOffset: 0,
        hasMore: false,
        chainHeight: 45,
        settledHeight: 40,
        settledBlockTimestampMs: Date.parse('2026-10-03T03:05:00Z'),
      };
    },
  });

  expect(pass2After).toBe(19);
  expect(pass2.daysMaterialized).toBe(1);
  expect(pass2.publishedCells).toBe(1);
  expect(pass2.lastMaterializedDay).toBe('2026-10-02');
  expect(pass2.cursorHeight).toBe(40);
  expect(releaseTable.get('468:-921:2026-10-02')).toEqual([468, -921, '2026-10-02', 11, 11, 11, 0]);
});

test('createChainObservationsReader sends Reader bearer token, finalized_only=true, and fails closed', async () => {
  const calls: Array<{ url: string; auth: string | undefined }> = [];
  const fakeFetch = (async (url: URL, init?: { headers?: Record<string, string> }) => {
    calls.push({ url: url.toString(), auth: init?.headers?.authorization });
    return {
      status: 200,
      text: async () => JSON.stringify({
        data: {
          items: [
            {
              commit_id: 'c1',
              station_id: 'PWS-1',
              owner_address: '0xAABBCC',
              lat_e1: 468,
              lon_e1: -921,
              height: 5,
              block_timestamp: '2026-10-01T12:00:00Z',
              observed_at: 1790855700,
              temperature_c: 14.5,
              provenance_class: 'real',
              has_quorum: true,
            },
          ],
          next_after: 5,
          next_offset: 0,
          has_more: false,
          chain_height: 10,
          settled_height: 5,
          settled_block_timestamp: '2026-10-01T12:00:00Z',
        },
      }),
    };
  }) as unknown as typeof import('../shared/core4-node-http.js').nodeHttpFetch;

  const reader = createChainObservationsReader('http://wrfcoin-node:8556', 'reader-secret', fakeFetch);
  const page = await reader({ after: 0, offset: 0, limit: 100 });
  expect(calls).toEqual([
    {
      url: 'http://wrfcoin-node:8556/transactions/contributions/observations?after=0&offset=0&limit=100&finalized_only=true',
      auth: 'Bearer reader-secret',
    },
  ]);
  expect(page.settledHeight).toBe(5);
  expect(page.items).toHaveLength(1);
  expect(page.items[0].ownerAddress).toBe('0xaabbcc');

  const failingReader = createChainObservationsReader(
    'http://wrfcoin-node:8556',
    'reader-secret',
    (async () => ({ status: 403, text: async () => '' })) as unknown as typeof import('../shared/core4-node-http.js').nodeHttpFetch,
  );
  await expect(failingReader({ after: 0, offset: 0, limit: 10 })).rejects.toThrow('Chain observations unavailable');
});

test('weather-daily-release-worker stays default-OFF when unset and fails closed on conflicting writer config', () => {
  expect(resolveDailyReleaseWriter({})).toBe('legacy');
  expect(resolveDailyReleaseWriter({ WRFCOIN_WEATHER_DAILY_RELEASE_ENABLED: 'true' })).toBe('onchain');
  expect(resolveDailyReleaseWriter({ WRFCOIN_WEATHER_DAILY_RELEASE_WRITER: 'onchain' })).toBe('onchain');
  expect(resolveDailyReleaseWriter({
    WRFCOIN_WEATHER_DAILY_RELEASE_WRITER: 'onchain',
    WRFCOIN_WEATHER_DAILY_RELEASE_ENABLED: 'true',
  })).toBe('onchain');
  expect(() => resolveDailyReleaseWriter({
    WRFCOIN_WEATHER_DAILY_RELEASE_WRITER: 'legacy',
    WRFCOIN_WEATHER_DAILY_RELEASE_ENABLED: 'true',
  })).toThrow(/Conflicting daily release writer/);
  expect(() => resolveDailyReleaseWriter({
    WRFCOIN_WEATHER_DAILY_RELEASE_WRITER: 'onchain',
    WRFCOIN_WEATHER_DAILY_RELEASE_ENABLED: 'false',
  })).toThrow(/Conflicting daily release writer/);
  expect(() => resolveDailyReleaseWriter({
    WRFCOIN_WEATHER_DAILY_RELEASE_WRITER: 'both',
  })).toThrow(/Invalid WRFCOIN_WEATHER_DAILY_RELEASE_WRITER/);

  const res = spawnSync(
    process.execPath,
    ['--import', 'tsx', path.join(process.cwd(), 'server/weather-daily-release-worker.ts'), '--once'],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://127.0.0.1:1/x',
        REDIS_URL: 'redis://127.0.0.1:1',
        WRFCOIN_WEATHER_DAILY_RELEASE_ENABLED: '',
        WRFCOIN_WEATHER_DAILY_RELEASE_WRITER: '',
      },
    },
  );
  expect(res.status).toBe(0);
  expect(res.stdout).toContain('"weatherDailyRelease":"disabled"');

  const conflict = spawnSync(
    process.execPath,
    ['--import', 'tsx', path.join(process.cwd(), 'server/weather-daily-release-worker.ts'), '--once'],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://127.0.0.1:1/x',
        REDIS_URL: 'redis://127.0.0.1:1',
        WRFCOIN_WEATHER_DAILY_RELEASE_WRITER: 'legacy',
        WRFCOIN_WEATHER_DAILY_RELEASE_ENABLED: 'true',
      },
    },
  );
  expect(conflict.status).toBe(1);
  expect(conflict.stderr).toContain('"weatherDailyRelease":"unavailable"');
});
