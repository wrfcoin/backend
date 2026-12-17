/**
 * Public station uptime (Epic 21): out of the hours the compare-history sampler looked at a station, in how many
 * it had a chain reading. Counts only, for the last 7 and 30 days.
 *
 *  - Writer: the compare-history sampler (station-compare-history.ts sampleStations). After it reads a station's
 *    chain tail for the current hour, it stores one row: the hour, and whether the newest reading was at most
 *    SAMPLE_MAX_AGE_S (one hour) old. It stores nothing for an hour in which it did not read the station: node
 *    unreachable or refusing, a cell on NWS hold, the pass full. Those hours are "not sampled", never "missing".
 *  - Reader: GET /api/stations/:alias/uptime (station-detail-routes.ts). It returns the counts, no timestamp,
 *    no location and no reading.
 *
 * Table station_hourly_presence (migration 0050): station id, start of the hour, one boolean. OFF unless
 * STATION_UPTIME_ENABLED=true, which also needs STATION_COMPARE_HISTORY_ENABLED=true (the sampler) and
 * migration 0050 applied by hand. Nothing here is paid or feeds rewards.
 */
import type { Query } from './station-compare-history.js';

export const stationUptimeEnabled = () => process.env.STATION_UPTIME_ENABLED === 'true';

export const UPTIME_WINDOWS_DAYS = [7, 30] as const;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** One row per station-hour. A later look in the same hour can only turn "not seen" into "seen". */
export const PRESENCE_UPSERT_SQL = `INSERT INTO station_hourly_presence (station_id, sampled_hour, reading_seen)
  VALUES ($1, $2, $3)
  ON CONFLICT (station_id, sampled_hour)
  DO UPDATE SET reading_seen = station_hourly_presence.reading_seen OR EXCLUDED.reading_seen`;

export const PRESENCE_PRUNE_SQL = 'DELETE FROM station_hourly_presence WHERE sampled_hour < $1';

/** $1 station, $2 start of the 7-day window, $3 start of the 30-day window, $4 end (start of the next hour). */
export const UPTIME_COUNTS_SQL = `SELECT
    count(*) FILTER (WHERE sampled_hour >= $2) AS sampled_7,
    count(*) FILTER (WHERE sampled_hour >= $2 AND reading_seen) AS seen_7,
    count(*) AS sampled_30,
    count(*) FILTER (WHERE reading_seen) AS seen_30
  FROM station_hourly_presence
  WHERE station_id = $1 AND sampled_hour >= $3 AND sampled_hour < $4`;

export interface UptimeWindow {
  days: number;
  /** Hours the sampler looked at the station. */
  hoursSampled: number;
  /** Of those, hours with a chain reading in the hour before the look. */
  hoursWithReading: number;
  /** hoursSampled - hoursWithReading. */
  hoursWithoutReading: number;
  /** Hours in the window the sampler did not look (not counted either way). */
  hoursNotSampled: number;
}

export interface UptimeView {
  status: 'ok' | 'no_samples';
  windows: UptimeWindow[];
  note: string;
}

export const UPTIME_NOTE =
  'Checked about once an hour: an hour counts as "with a reading" when the station\'s newest chain reading was at most an hour old. Hours not checked are not counted either way. For information only; it does not change rewards.';

const count = (v: unknown): number => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
};

/** The window bounds, on whole hours: the current hour is included. */
export function uptimeBounds(nowMs: number) {
  const nextHour = Math.floor(nowMs / HOUR_MS) * HOUR_MS + HOUR_MS;
  return {
    end: new Date(nextHour).toISOString(),
    start7: new Date(nextHour - 7 * DAY_MS).toISOString(),
    start30: new Date(nextHour - 30 * DAY_MS).toISOString(),
  };
}

/** Pure: the public view from one counts row. Counts that do not add up are clamped, never trusted past the window. */
export function uptimeFromRow(row: Record<string, unknown> | undefined): UptimeView {
  const raw = {
    7: { sampled: count(row?.sampled_7), seen: count(row?.seen_7) },
    30: { sampled: count(row?.sampled_30), seen: count(row?.seen_30) },
  };
  const windows = UPTIME_WINDOWS_DAYS.map((days) => {
    const hoursInWindow = days * 24;
    const hoursSampled = Math.min(raw[days].sampled, hoursInWindow);
    const hoursWithReading = Math.min(raw[days].seen, hoursSampled);
    return {
      days,
      hoursSampled,
      hoursWithReading,
      hoursWithoutReading: hoursSampled - hoursWithReading,
      hoursNotSampled: hoursInWindow - hoursSampled,
    };
  });
  return { status: windows[1].hoursSampled === 0 ? 'no_samples' : 'ok', windows, note: UPTIME_NOTE };
}

export async function readUptime(query: Query, stationId: string, nowMs: number): Promise<UptimeView> {
  const b = uptimeBounds(nowMs);
  const result = await query(UPTIME_COUNTS_SQL, [stationId, b.start7, b.start30, b.end]);
  return uptimeFromRow(result.rows[0]);
}

export const PRESENCE_RETENTION_MS = 90 * DAY_MS;
