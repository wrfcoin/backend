/** The consent table and its SQL on a disposable PostgreSQL (BACKFILL_TEST_PG_URL, as the other real-PG suites). */
import { readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { INSERT_CONSENT_SQL, approvalsForDay, latestHold, placeHold, submitConsent } from '../server/services/station-archive-consent';
import { recordPositionChecks } from '../server/services/station-public-position';
import { ALICE, BOB, CHAIN, FakeChain, OTHER, PHONE, RULES, T0, answer } from './helpers/station-archive-consent-fixtures';

const url = process.env.BACKFILL_TEST_PG_URL;
if (process.env.STATION_ARCHIVE_REQUIRE_PG === '1' && !url) throw new Error('the archive consent PostgreSQL tests would have been skipped');
const describePg = url ? describe : describe.skip;
// Found by name: the number may change when the migration is merged.
const migration = ['_station_archive_consent.sql', '_station_position_checks.sql']
  .map((end) => readFileSync(`drizzle/migrations/${readdirSync('drizzle/migrations').find((name) => name.endsWith(end))!}`, 'utf8')).join('--> statement-breakpoint\n');

describePg('station_archive_consents on PostgreSQL', () => {
  let admin: pg.Client;
  let pool: pg.Pool;
  const database = `archive_consent_${process.pid}_${randomUUID().replace(/-/g, '')}`;
  const chain = new FakeChain();
  const deps = () => ({ pool, chain: CHAIN, readChainStation: chain.read, now: () => T0, rules: RULES });

  beforeAll(async () => {
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url!).hostname)) throw new Error('needs a disposable loopback PostgreSQL');
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`);
    const own = new URL(url!);
    own.pathname = `/${database}`;
    pool = new pg.Pool({ connectionString: own.toString(), max: 8 });
    for (let run = 0; run < 2; run += 1) { // rerunnable
      for (const statement of migration.split('--> statement-breakpoint')) await pool.query(statement);
    }
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS "${database}"`);
    await admin?.end();
  });
  const check = (stations: [string, number][], at: number) => recordPositionChecks((sql, params) => pool.query(sql, params),
    stations.map(([station_id, latitude]) => ({ station_id, latitude, longitude: 20.5, elevation_meters: null })), at);
  beforeEach(async () => {
    await pool.query('TRUNCATE station_archive_consents, station_archive_holds, station_position_checks');
    await check([[PHONE, 10.1], [OTHER, 10.1]], T0 + 2 * 86_400);
  });

  it('keeps one position check per station, the newest', async () => {
    await check([[PHONE, 10.1234567]], T0);
    expect((await pool.query('SELECT station_id, on_grid, checked_at FROM station_position_checks ORDER BY station_id')).rows).toEqual([
      { station_id: PHONE, on_grid: false, checked_at: String(T0) }, { station_id: OTHER, on_grid: true, checked_at: String(T0 + 2 * 86_400) }]);
    expect(await submitConsent(deps(), PHONE, answer(ALICE, PHONE))).toMatchObject({ code: 'POSITION_TOO_EXACT' });
    expect(await submitConsent(deps(), OTHER, answer(BOB, OTHER))).toMatchObject({ counter: 1 });
  });

  it('stores answers in order and approves only the latest yes', async () => {
    expect(await submitConsent(deps(), PHONE, answer(ALICE, PHONE))).toMatchObject({ counter: 1 });
    expect(await submitConsent(deps(), OTHER, answer(BOB, OTHER))).toMatchObject({ counter: 1 });
    expect((await approvalsForDay({ ...deps(), now: () => T0 + 2 * 86_400 }, '2026-12-21')).approvals.stations).toHaveLength(2);
    expect(await submitConsent(deps(), PHONE, answer(ALICE, PHONE, { answer: 'no', counter: 2 }))).toMatchObject({ counter: 2 });
    expect(await submitConsent(deps(), PHONE, answer(ALICE, PHONE))).toMatchObject({ code: 'ANSWER_OUT_OF_DATE' });
    const { approvals, leftOut } = await approvalsForDay({ ...deps(), now: () => T0 + 2 * 86_400 }, '2026-12-21');
    expect([approvals.stations.map((s) => s.id), leftOut]).toEqual([[OTHER], { ANSWER_NO: 1 }]);
  });

  it('keeps exactly one of several answers sent at the same moment', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      submitConsent(deps(), PHONE, answer(ALICE, PHONE, { answer: i % 2 ? 'yes' : 'no', expiresAt: T0 + 100 + i }))));
    expect(results.filter((r) => 'counter' in r)).toHaveLength(1);
    expect((await pool.query('SELECT 1 FROM station_archive_consents')).rows).toHaveLength(1);
  });

  it('answers "out of date" when another answer is being stored at that moment', async () => {
    const first = await pool.connect();
    try {
      await first.query('BEGIN');
      await first.query(INSERT_CONSENT_SQL, [PHONE, 1, '1', 'n', ALICE.address, ALICE.pubkey, 'no', 'phone', '2', 'ab'.repeat(32), 1, '00'.repeat(64), 1, null]);
      const second = submitConsent(deps(), PHONE, answer(ALICE, PHONE)).then((r) => r, (e) => e);
      await new Promise((resolve) => setTimeout(resolve, 300)); // the second insert now waits for the first
      await first.query('COMMIT');
      expect(await second).toMatchObject({ code: 'ANSWER_OUT_OF_DATE' });
    } finally { first.release(); }
  });

  it('has no gap in the counters, whatever the caller checked', async () => {
    await pool.query(INSERT_CONSENT_SQL, [PHONE, 5, '1', 'n', ALICE.address, ALICE.pubkey, 'no', 'phone', '2', 'ab'.repeat(32), 1, '00'.repeat(64), 1, null]);
    expect((await pool.query('SELECT 1 FROM station_archive_consents')).rows).toEqual([]);
  });

  it('refuses to change or delete an answer', async () => {
    await submitConsent(deps(), PHONE, answer(ALICE, PHONE));
    await expect(pool.query('UPDATE station_archive_consents SET answer = \'no\'')).rejects.toThrow('rows are only added');
    await expect(pool.query('DELETE FROM station_archive_consents')).rejects.toThrow('rows are only added');
  });

  it('keeps stops placed by hand, and the newest one counts', async () => {
    await submitConsent(deps(), PHONE, answer(ALICE, PHONE));
    expect(await latestHold(pool, PHONE)).toBeNull();
    await placeHold(pool, PHONE, T0 - 5);
    expect((await approvalsForDay({ ...deps(), now: () => T0 + 2 * 86_400 }, '2026-12-21')).approvals.stations).toHaveLength(1); // the yes came later
    await placeHold(pool, PHONE, T0 + 5);
    expect(await latestHold(pool, PHONE)).toBe(T0 + 5);
    expect((await approvalsForDay({ ...deps(), now: () => T0 + 2 * 86_400 }, '2026-12-21')).leftOut).toEqual({ STOPPED_BY_HAND: 1 });
    await expect(pool.query('DELETE FROM station_archive_holds')).rejects.toThrow('rows are only added');
  });

  it('refuses an older station id at the table as well', async () => {
    await submitConsent(deps(), PHONE, answer(ALICE, PHONE));
    await expect(pool.query(`INSERT INTO station_archive_consents SELECT 'PWS-EXAMPLE-01', counter, chain_id, network_id, owner_address,
      owner_pubkey, answer, notice_kind, notice_version, notice_sha256, expires_at, signature, received_at, owner_nonce FROM station_archive_consents`)).rejects.toThrow('check constraint');
  });
});
