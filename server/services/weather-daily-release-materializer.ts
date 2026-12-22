/**
 * Opt-in on-chain daily temperature release materializer.
 *
 * Reads finalized weather observations from core4's internal Reader-gated cursor
 * endpoint (`GET /transactions/contributions/observations?finalized_only=true`),
 * applies the 0.1-degree cell and 5-distinct-owner k-anonymity release policy,
 * and writes ONLY immutable anonymized daily summaries into
 * `weather_temperature_daily_release` (`INSERT ... ON CONFLICT DO NOTHING`).
 *
 * Privacy & determinism guarantees:
 *   - Zero raw observations or fine coordinates are persisted in Postgres.
 *   - Cell coordinates (`lat_e1`, `lon_e1`) arrive already quantized to 0.1 deg.
 *   - A UTC day D is materialized only once `settled_block_timestamp` has passed
 *     `D_end + PUBLISH_GRACE_SECONDS (2 h) + DAY_CUTOFF_MARGIN_SECONDS (1 h)`
 *     (`ONCHAIN_PUBLISH_DELAY_SECONDS`, 3 h), ensuring both block finality and
 *     ~1 h of chain time past the 2 h grace window for late reveals to attain
 *     oracle attestation quorum before day D is sealed.
 *   - Only `provenance_class === 'real'` and `has_quorum === true` readings with
 *     finite temperature in `[MIN_TEMPERATURE_C, MAX_TEMPERATURE_C]`,
 *     `observed_at` inside UTC day D, and `block_timestamp <= D_end + grace` are
 *     counted.
 *   - Phone filler is left out: a 0 C the phone did not measure (utils/measured-values.ts).
 *   - `MIN_DAY_CONTRIBUTORS` (5) counts distinct `owner_address` (not station_id
 *     alone) so one operator with 5 stations in a cell cannot defeat k-anonymity.
 *   - Sub-threshold cells are written as immutable all-NULL rows so they stay
 *     suppressed (`ON CONFLICT DO NOTHING`); published cells round min/max/mean
 *     to 0.5 C and bucket counts down to multiples of 10.
 */
import { nodeHttpFetch } from '../../shared/core4-node-http.js';
import { isPhoneFiller } from '../utils/measured-values.js';
import {
  DAY_CUTOFF_MARGIN_SECONDS,
  MAX_TEMPERATURE_C,
  MIN_DAY_CONTRIBUTORS,
  MIN_TEMPERATURE_C,
  ONCHAIN_PUBLISH_DELAY_SECONDS,
  PUBLISH_GRACE_SECONDS,
  type Queryable,
  type TransactionRunner,
} from './temperature-history.js';

export { DAY_CUTOFF_MARGIN_SECONDS, ONCHAIN_PUBLISH_DELAY_SECONDS };

export const MAX_PAGES_PER_PASS = 250;
export const MAX_OBSERVATIONS_PER_PASS = 250_000;
export const PAGE_LIMIT = 100;

export interface ChainObservationItem {
  commitId: string;
  stationId: string;
  ownerAddress: string;
  latE1: number;
  lonE1: number;
  height: number;
  blockTimestampMs: number;
  observedAtMs: number;
  temperatureC: number;
  /** A phone's temperature that was not measured (utils/measured-values.ts). */
  phoneFiller?: boolean;
  provenanceClass: string | null;
  hasQuorum: boolean;
}

export interface ChainObservationsPage {
  items: ChainObservationItem[];
  nextAfter: number;
  nextOffset: number;
  hasMore: boolean;
  chainHeight: number;
  settledHeight: number;
  settledBlockTimestampMs: number | null;
}

export type ChainObservationsReader = (cursor: {
  after: number;
  offset: number;
  limit: number;
}) => Promise<ChainObservationsPage>;

export interface DailyReleaseRow {
  latE1: number;
  lonE1: number;
  day: string;
  minC: number | null;
  maxC: number | null;
  meanC: number | null;
  countBucket: number | null;
}

export interface MaterializePassSummary {
  pagesRead: number;
  observationsScanned: number;
  daysMaterialized: number;
  cellsWritten: number;
  publishedCells: number;
  suppressedCells: number;
  cursorHeight: number;
  lastMaterializedDay: string | null;
  reachedSettledTip: boolean;
}

function utcDayFromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function dayStartMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

function dayEndMs(day: string): number {
  return dayStartMs(day) + 86_400_000;
}

function nextUtcDay(day: string): string {
  return utcDayFromMs(dayEndMs(day));
}

/**
 * Exclusive upper UTC day bound for final materialization: every UTC day D
 * strictly before the returned YYYY-MM-DD has satisfied
 * `D_end + PUBLISH_GRACE_SECONDS (2 h) + DAY_CUTOFF_MARGIN_SECONDS (1 h) <= settledBlockTimestampMs`.
 * Individual reading inclusion still checks `block_timestamp <= D_end + PUBLISH_GRACE_SECONDS`.
 */
export function eligibleFinalizedDayBoundary(settledBlockTimestampMs: number): string {
  return utcDayFromMs(settledBlockTimestampMs - ONCHAIN_PUBLISH_DELAY_SECONDS * 1000);
}

export function roundHalfDegree(value: number): number {
  return Math.round(value * 2) / 2 + 0;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Core4 `observed_at` is Unix seconds; guard against ms vs s unambiguously.
    return raw < 1e12 ? Math.trunc(raw) * 1000 : Math.trunc(raw);
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n) && n > 0) return n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function parseNonNegInt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isSafeInteger(n) && n >= 0) return n;
  }
  return null;
}

function parseItem(raw: unknown): ChainObservationItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const commitId = typeof r.commit_id === 'string' ? r.commit_id.trim() : '';
  const stationId = typeof r.station_id === 'string' ? r.station_id.trim() : '';
  const ownerAddress = typeof r.owner_address === 'string' ? r.owner_address.trim().toLowerCase() : '';
  const latE1 = typeof r.lat_e1 === 'number' && Number.isInteger(r.lat_e1) ? r.lat_e1 : null;
  const lonE1 = typeof r.lon_e1 === 'number' && Number.isInteger(r.lon_e1) ? r.lon_e1 : null;
  const height = parseNonNegInt(r.height);
  const blockTimestampMs = parseTimestampMs(r.block_timestamp);
  const observedAtMs = parseTimestampMs(r.observed_at);
  const temperatureC = typeof r.temperature_c === 'number' && Number.isFinite(r.temperature_c) ? r.temperature_c : null;
  const provenanceClass = typeof r.provenance_class === 'string' ? r.provenance_class.trim().toLowerCase() : null;
  const hasQuorum = r.has_quorum === true;
  if (
    !commitId ||
    !stationId ||
    !ownerAddress ||
    latE1 === null ||
    lonE1 === null ||
    latE1 < -900 ||
    latE1 > 900 ||
    lonE1 < -1800 ||
    lonE1 > 1800 ||
    height === null ||
    height < 1 ||
    blockTimestampMs === null ||
    observedAtMs === null ||
    temperatureC === null
  ) {
    return null;
  }
  return {
    commitId,
    stationId,
    ownerAddress,
    latE1,
    lonE1,
    height,
    blockTimestampMs,
    observedAtMs,
    temperatureC,
    phoneFiller: isPhoneFiller(stationId, { values: { temperature_c: temperatureC }, phone_filler: r.phone_filler }),
    provenanceClass,
    hasQuorum,
  };
}

export function createChainObservationsReader(
  nodeUrl: string,
  readerToken: string,
  fetchImpl: typeof nodeHttpFetch = nodeHttpFetch,
): ChainObservationsReader {
  let base: URL;
  try {
    base = new URL(nodeUrl);
  } catch {
    throw new Error('Daily release configuration unavailable');
  }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('Daily release configuration unavailable');
  }
  const token = readerToken.trim();
  if (!token) throw new Error('Daily release configuration unavailable');

  return async ({ after, offset, limit }) => {
    const url = new URL('/transactions/contributions/observations', base);
    url.searchParams.set('after', String(after));
    url.searchParams.set('offset', String(offset));
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('finalized_only', 'true');
    let response: Awaited<ReturnType<typeof nodeHttpFetch>>;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error('Chain observations unavailable');
    }
    if (response.status !== 200) {
      throw new Error('Chain observations unavailable');
    }
    let payload: unknown;
    try {
      payload = JSON.parse(await response.text());
    } catch {
      throw new Error('Chain observations unavailable');
    }
    const data = (payload as { data?: Record<string, unknown> } | null)?.data;
    if (!data || !Array.isArray(data.items)) {
      throw new Error('Chain observations unavailable');
    }
    const nextAfter = parseNonNegInt(data.next_after);
    const nextOffset = parseNonNegInt(data.next_offset);
    const chainHeight = parseNonNegInt(data.chain_height);
    const settledHeight = parseNonNegInt(data.settled_height);
    if (
      nextAfter === null ||
      nextOffset === null ||
      chainHeight === null ||
      settledHeight === null ||
      typeof data.has_more !== 'boolean'
    ) {
      throw new Error('Chain observations unavailable');
    }
    const settledBlockTimestampMs =
      data.settled_block_timestamp === null || data.settled_block_timestamp === undefined
        ? null
        : parseTimestampMs(data.settled_block_timestamp);
    if (settledHeight > 0 && data.settled_block_timestamp != null && settledBlockTimestampMs === null) {
      throw new Error('Chain observations unavailable');
    }
    const items: ChainObservationItem[] = [];
    for (const raw of data.items) {
      const parsed = parseItem(raw);
      if (parsed) items.push(parsed);
    }
    return {
      items,
      nextAfter,
      nextOffset,
      hasMore: data.has_more,
      chainHeight,
      settledHeight,
      settledBlockTimestampMs,
    };
  };
}

/**
 * Pure aggregator: filters qualifying on-chain readings for completed UTC days
 * `< eligibleBoundaryDay` and computes privacy-compliant 0.1-deg daily releases
 * counting distinct `owner_address` against `MIN_DAY_CONTRIBUTORS` (5).
 */
export function aggregateDailyReleases(
  observations: readonly ChainObservationItem[],
  eligibleBoundaryDay: string,
  settledHeight: number,
  lastMaterializedDay: string | null = null,
): DailyReleaseRow[] {
  interface Bucket {
    latE1: number;
    lonE1: number;
    day: string;
    owners: Set<string>;
    min: number;
    max: number;
    sum: number;
    count: number;
  }

  const seenCommits = new Set<string>();
  const buckets = new Map<string, Bucket>();

  for (const obs of observations) {
    if (obs.height > settledHeight) continue;
    if (obs.provenanceClass !== 'real' || !obs.hasQuorum) continue;
    // Filtered here, not in parseItem: the reading still moves the scan cursor.
    if (obs.phoneFiller) continue;
    if (!Number.isFinite(obs.temperatureC) || obs.temperatureC < MIN_TEMPERATURE_C || obs.temperatureC > MAX_TEMPERATURE_C) {
      continue;
    }
    const day = utcDayFromMs(obs.observedAtMs);
    if (day >= eligibleBoundaryDay) continue;
    if (lastMaterializedDay !== null && day <= lastMaterializedDay) continue;
    // Block inclusion cutoff: mirrors temperature-history.ts received_at <= D_end + grace.
    if (obs.blockTimestampMs > dayEndMs(day) + PUBLISH_GRACE_SECONDS * 1000) continue;
    // Deduplicate commit_id in case overlapping pages ever repeat a commit.
    if (seenCommits.has(obs.commitId)) continue;
    seenCommits.add(obs.commitId);

    const key = `${obs.latE1}:${obs.lonE1}:${day}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        latE1: obs.latE1,
        lonE1: obs.lonE1,
        day,
        owners: new Set<string>(),
        min: obs.temperatureC,
        max: obs.temperatureC,
        sum: 0,
        count: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.owners.add(obs.ownerAddress);
    if (obs.temperatureC < bucket.min) bucket.min = obs.temperatureC;
    if (obs.temperatureC > bucket.max) bucket.max = obs.temperatureC;
    bucket.sum += obs.temperatureC;
    bucket.count += 1;
  }

  const rows: DailyReleaseRow[] = [];
  for (const b of buckets.values()) {
    if (b.owners.size < MIN_DAY_CONTRIBUTORS) {
      rows.push({
        latE1: b.latE1,
        lonE1: b.lonE1,
        day: b.day,
        minC: null,
        maxC: null,
        meanC: null,
        countBucket: null,
      });
    } else {
      rows.push({
        latE1: b.latE1,
        lonE1: b.lonE1,
        day: b.day,
        minC: roundHalfDegree(b.min),
        maxC: roundHalfDegree(b.max),
        meanC: roundHalfDegree(b.sum / b.count),
        countBucket: Math.floor(b.count / 10) * 10,
      });
    }
  }

  rows.sort((a, b) => a.day.localeCompare(b.day) || a.latE1 - b.latE1 || a.lonE1 - b.lonE1);
  return rows;
}

export const READ_CURSOR_SQL = `
  SELECT last_settled_height, to_char(last_materialized_day, 'YYYY-MM-DD') AS last_materialized_day
  FROM weather_daily_release_cursor
  WHERE id = 1`;

export const INSERT_DAILY_RELEASE_SQL = `
  INSERT INTO weather_temperature_daily_release (lat_e1, lon_e1, day, min_c, max_c, mean_c, count_bucket)
  VALUES ($1::int, $2::int, $3::date, $4::numeric, $5::numeric, $6::numeric, $7::int)
  ON CONFLICT (lat_e1, lon_e1, day) DO NOTHING`;

export const UPSERT_CURSOR_SQL = `
  INSERT INTO weather_daily_release_cursor (id, last_settled_height, last_materialized_day, updated_at)
  VALUES (1, $1::bigint, $2::date, now())
  ON CONFLICT (id) DO UPDATE
  SET last_settled_height = EXCLUDED.last_settled_height,
      last_materialized_day = COALESCE(EXCLUDED.last_materialized_day, weather_daily_release_cursor.last_materialized_day),
      updated_at = now()`;

async function readCursor(tx: Queryable): Promise<{ lastSettledHeight: number; lastMaterializedDay: string | null }> {
  const { rows } = await tx.execute(READ_CURSOR_SQL, []);
  const row = rows[0];
  if (!row) return { lastSettledHeight: 0, lastMaterializedDay: null };
  const height = parseNonNegInt(row.last_settled_height) ?? 0;
  const day = typeof row.last_materialized_day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.last_materialized_day)
    ? row.last_materialized_day
    : null;
  return { lastSettledHeight: height, lastMaterializedDay: day };
}

/**
 * Run one bounded materialization pass:
 *   1. Reads cursor from `weather_daily_release_cursor`.
 *   2. Scans finalized blocks via `reader` (up to `maxPages` / `maxObservations`).
 *   3. Computes the deterministic finalized UTC day boundary.
 *   4. Writes ONLY completed, finalized UTC days (`ON CONFLICT DO NOTHING`) and
 *      advances `last_settled_height` safely to just before the next unfinalized
 *      day's UTC midnight so zero midnight/grace-window readings are ever lost.
 */
export async function materializeDailyReleasesOnce(options: {
  run: TransactionRunner;
  reader: ChainObservationsReader;
  maxPages?: number;
  maxObservations?: number;
}): Promise<MaterializePassSummary> {
  const maxPages = options.maxPages ?? MAX_PAGES_PER_PASS;
  const maxObservations = options.maxObservations ?? MAX_OBSERVATIONS_PER_PASS;

  const cursor = await options.run(tx => readCursor(tx));
  let after = cursor.lastSettledHeight;
  let offset = 0;
  let pagesRead = 0;
  let settledHeight = cursor.lastSettledHeight;
  let settledBlockTimestampMs: number | null = null;
  let reachedSettledTip = false;
  const observations: ChainObservationItem[] = [];

  while (pagesRead < maxPages && observations.length < maxObservations) {
    const page = await options.reader({ after, offset, limit: PAGE_LIMIT });
    pagesRead += 1;
    settledHeight = page.settledHeight;
    settledBlockTimestampMs = page.settledBlockTimestampMs;
    for (const item of page.items) {
      if (observations.length < maxObservations) observations.push(item);
    }
    const progressed = page.nextAfter > after || (page.nextAfter === after && page.nextOffset > offset);
    after = page.nextAfter;
    offset = page.nextOffset;
    if (!page.hasMore) {
      reachedSettledTip = true;
      break;
    }
    if (!progressed) break;
  }

  // No finalized blocks yet or node did not supply a settled timestamp.
  if (settledHeight === 0 || settledBlockTimestampMs === null) {
    return {
      pagesRead,
      observationsScanned: observations.length,
      daysMaterialized: 0,
      cellsWritten: 0,
      publishedCells: 0,
      suppressedCells: 0,
      cursorHeight: cursor.lastSettledHeight,
      lastMaterializedDay: cursor.lastMaterializedDay,
      reachedSettledTip,
    };
  }

  // If we did not finish scanning up to settled_height in this pass, only
  // materialize days whose entire 2h grace + 1h cutoff margin was covered by
  // the blocks we actually scanned (strictly before the newest scanned
  // observation's block timestamp). When we reached settled_height, use
  // settled_block_timestamp.
  let effectiveCutoffMs: number | null;
  if (reachedSettledTip) {
    effectiveCutoffMs = settledBlockTimestampMs;
  } else if (observations.length > 0) {
    effectiveCutoffMs = observations.reduce(
      (maxTs, obs) => (obs.blockTimestampMs > maxTs ? obs.blockTimestampMs : maxTs),
      0,
    );
  } else {
    effectiveCutoffMs = null;
  }

  if (effectiveCutoffMs === null || effectiveCutoffMs <= ONCHAIN_PUBLISH_DELAY_SECONDS * 1000) {
    return {
      pagesRead,
      observationsScanned: observations.length,
      daysMaterialized: 0,
      cellsWritten: 0,
      publishedCells: 0,
      suppressedCells: 0,
      cursorHeight: cursor.lastSettledHeight,
      lastMaterializedDay: cursor.lastMaterializedDay,
      reachedSettledTip,
    };
  }

  const eligibleBoundaryDay = eligibleFinalizedDayBoundary(effectiveCutoffMs);
  const releaseRows = aggregateDailyReleases(
    observations,
    eligibleBoundaryDay,
    settledHeight,
    cursor.lastMaterializedDay,
  );

  // Determine the safe next cursor height: never advance past any block that
  // contains an observation for an unfinalized day (>= eligibleBoundaryDay),
  // nor past blocks whose timestamp is at/after eligibleBoundaryDay 00:00Z.
  // That retains at most a ~2h overlap for the next pass while guaranteeing
  // zero dropped observations across UTC midnight without storing raw rows.
  const boundaryStartMs = dayStartMs(eligibleBoundaryDay);
  let safeCursorHeight = cursor.lastSettledHeight;
  let earliestProtectedHeight: number | null = null;
  let highestPreBoundaryHeight: number | null = null;

  for (const obs of observations) {
    const obsDay = utcDayFromMs(obs.observedAtMs);
    if (obsDay >= eligibleBoundaryDay || obs.blockTimestampMs >= boundaryStartMs) {
      if (earliestProtectedHeight === null || obs.height < earliestProtectedHeight) {
        earliestProtectedHeight = obs.height;
      }
    } else if (highestPreBoundaryHeight === null || obs.height > highestPreBoundaryHeight) {
      highestPreBoundaryHeight = obs.height;
    }
  }

  if (earliestProtectedHeight !== null) {
    safeCursorHeight = Math.max(cursor.lastSettledHeight, earliestProtectedHeight - 1);
  } else if (reachedSettledTip) {
    // Every block through settledHeight was scanned and contained zero
    // observations at or after eligibleBoundaryDay, so advancing to
    // settledHeight cannot skip any observation for an unfinalized day.
    safeCursorHeight = Math.max(cursor.lastSettledHeight, settledHeight);
  } else if (highestPreBoundaryHeight !== null) {
    safeCursorHeight = Math.max(cursor.lastSettledHeight, highestPreBoundaryHeight);
  }

  // Track the highest materialized day across this pass.
  const materializedDays = new Set(releaseRows.map(r => r.day));
  let newestMaterializedDay = cursor.lastMaterializedDay;
  for (const d of materializedDays) {
    if (newestMaterializedDay === null || d > newestMaterializedDay) newestMaterializedDay = d;
  }
  // If we reached settled tip and passed a full quiet day with 0 rows, still
  // avoid regressing lastMaterializedDay; if rows were materialized, record max.
  const publishedCells = releaseRows.filter(r => r.minC !== null).length;
  const suppressedCells = releaseRows.length - publishedCells;

  if (releaseRows.length > 0 || safeCursorHeight > cursor.lastSettledHeight) {
    await options.run(async (tx) => {
      for (const row of releaseRows) {
        await tx.execute(INSERT_DAILY_RELEASE_SQL, [
          row.latE1,
          row.lonE1,
          row.day,
          row.minC,
          row.maxC,
          row.meanC,
          row.countBucket,
        ]);
      }
      await tx.execute(UPSERT_CURSOR_SQL, [safeCursorHeight, newestMaterializedDay]);
    });
  }

  // Silence unused helper warning while keeping UTC day progression helper available.
  void nextUtcDay;

  return {
    pagesRead,
    observationsScanned: observations.length,
    daysMaterialized: materializedDays.size,
    cellsWritten: releaseRows.length,
    publishedCells,
    suppressedCells,
    cursorHeight: safeCursorHeight,
    lastMaterializedDay: newestMaterializedDay,
    reachedSettledTip,
  };
}
