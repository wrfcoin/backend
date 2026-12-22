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

/** $1 station, $2 start of the 30-day window, $3 end (start of the next hour). At most 720 rows. */
export const PRESENCE_HOURS_SQL = `SELECT extract(epoch FROM sampled_hour)::bigint AS hour_s, reading_seen
  FROM station_hourly_presence
  WHERE station_id = $1 AND sampled_hour >= $2 AND sampled_hour < $3
  ORDER BY sampled_hour`;

/** An hour of the day needs this many looks before anything is said about it. */
export const QUIET_MIN_LOOKS = 7;
/** An hour of the day is "usually quiet" when at most this share of its looks found a reading... */
export const QUIET_MAX_SEEN_SHARE = 0.25;
/** ...while the station reported in at least this share of the looks at the other hours. */
export const OTHERWISE_MIN_SEEN_SHARE = 0.75;

export interface PresenceHour { hourS: number; seen: boolean }

export type ReportingGaps =
  | { status: 'no_samples' }
  | {
      status: 'ok';
      days: 30;
      hoursSampled: number;
      /** Runs of one or more checked hours in a row without a reading. */
      gapCount: number;
      longestGapHours: number;
      /** Checked hours without a reading up to the newest look; 0 when that look found one. */
      currentGapHours: number;
      /** Hours of the day (UTC, 0-23) in which the station is usually silent although it reports at other times. */
      usuallyQuietHoursUtc: number[];
      note: string;
    };

export const GAPS_NOTE =
  'Counted from checks made about once an hour. An hour that was not checked ends a gap, so a real gap can be longer than shown. Regular quiet hours often mean a battery, solar panel or Wi-Fi that drops out at the same time each day.';

/** Pure: where a station's readings stop, from its checked hours (any order, one entry per hour). */
export function reportingGaps(hours: ReadonlyArray<PresenceHour>): ReportingGaps {
  if (hours.length === 0) return { status: 'no_samples' };
  const sorted = [...hours].sort((a, b) => a.hourS - b.hourS);
  let gapCount = 0;
  let longest = 0;
  let run = 0;
  let previous: number | null = null;
  const byHour = Array.from({ length: 24 }, () => ({ looks: 0, seen: 0 }));
  for (const h of sorted) {
    // An hour nobody checked is unknown, so a run never continues across it.
    if (previous !== null && h.hourS - previous !== 3600) run = 0;
    if (h.seen) run = 0;
    else {
      if (run === 0) gapCount += 1;
      run += 1;
      longest = Math.max(longest, run);
    }
    previous = h.hourS;
    const slot = byHour[Math.floor((h.hourS % 86_400) / 3600)];
    slot.looks += 1;
    if (h.seen) slot.seen += 1;
  }
  const quiet = (s: { looks: number; seen: number }) => s.looks >= QUIET_MIN_LOOKS && s.seen <= s.looks * QUIET_MAX_SEEN_SHARE;
  const others = byHour.filter((s) => !quiet(s));
  const otherLooks = others.reduce((n, s) => n + s.looks, 0);
  const otherSeen = others.reduce((n, s) => n + s.seen, 0);
  // A station that is mostly silent has no daily pattern to point at.
  const patterned = otherLooks > 0 && otherSeen >= otherLooks * OTHERWISE_MIN_SEEN_SHARE;
  return {
    status: 'ok',
    days: 30,
    hoursSampled: sorted.length,
    gapCount,
    longestGapHours: longest,
    currentGapHours: run,
    usuallyQuietHoursUtc: patterned ? byHour.flatMap((s, i) => (quiet(s) ? [i] : [])) : [],
    note: GAPS_NOTE,
  };
}

/** For the station's owner only: the hours of the day are more than the public counts say. */
export async function readReportingGaps(query: Query, stationId: string, nowMs: number): Promise<ReportingGaps> {
  const b = uptimeBounds(nowMs);
  const result = await query(PRESENCE_HOURS_SQL, [stationId, b.start30, b.end]);
  return reportingGaps(result.rows.map((r) => ({ hourS: Number(r.hour_s), seen: r.reading_seen === true })));
}

export const PRESENCE_RETENTION_MS = 90 * DAY_MS;
