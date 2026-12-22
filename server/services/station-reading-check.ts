/**
 * "Is my station reading right?": private advice to a station's owner when its readings look like
 * a sensor needs attention.
 *
 * Two sources, nothing new is fetched from outside:
 *
 *  - The station's newest chain readings (chain-station-tail.ts, usually the last 80 minutes or so).
 *  - The hourly pairs the compare-history sampler stores (station_compare_samples): the station's
 *    reading beside the nearest National Weather Service observation.
 *
 * What is looked for, and why each is unlikely to be weather:
 *
 *  - Outdoor sensor silent: pressure (measured indoors, at the console) keeps arriving while
 *    temperature has stopped, on a station that did report temperature this week.
 *  - Dew point above temperature: impossible in air.
 *  - Jump and back: one or two readings far away from both neighbours, which agree with each other.
 *    A one-way jump is never flagged: fronts, storms and downslope winds do that.
 *  - Stuck value: the same number hour after hour while the NWS station's clearly changed. Not
 *    flagged where weather really does hold a value still: temperature near freezing (melting
 *    snow), humidity near saturation (fog) or at the bottom of a sensor's range.
 *
 * A plain difference from the NWS station is never flagged: hills, coast and valleys cause it.
 * Pressure is never judged by its size, because it may be station or sea-level pressure.
 *
 * Collector stations reach this code with humidity and dew point null until the node returns
 * `display_values` (utils/display-values.ts), and with rain 0 when there is no rain gauge. A check without its data is listed in `notChecked`, never passed
 * over in silence, and rain is not checked at all.
 *
 * Advice only. It goes to the owner only (station-owner-insights-routes.ts), is not stored, and
 * feeds no reward, chain data, reputation, verification or public status.
 *
 * OFF unless STATION_READING_CHECK_ENABLED=true. The stuck and silent checks also need the
 * compare-history sampler (STATION_COMPARE_HISTORY_ENABLED=true, migration 0046).
 */
import { displayHumidityAndDewpoint } from '../utils/display-values.js';
import { dominantReference, type CompareSample } from './station-compare-history.js';

export const stationReadingCheckEnabled = () => process.env.STATION_READING_CHECK_ENABLED === 'true';

/** Days of hourly pairs read. */
export const SAMPLE_DAYS = 7;
/** With no reading newer than this there is nothing current to advise on. */
export const MAX_READING_AGE_S = 2 * 3600;
const FUTURE_SKEW_S = 300;

export const SILENT_MIN_READINGS = 6;
export const SILENT_MIN_SPAN_S = 25 * 60;
export const DEW_EXCESS_C = 1;
export const DEW_MIN_READINGS = 3;
/** Out and back between two neighbours at most this far apart in time. */
export const SPIKE_MAX_SPAN_S = 30 * 60;
export const SPIKE = {
  temperature_c: { away: 10, neighboursWithin: 2 },
  pressure_hpa: { away: 8, neighboursWithin: 2 },
} as const;
/** Two values this close count as the same: stored values are rounded to 0.1 or coarser. */
const SAME_WITHIN = 0.01;
const STUCK_MAX_GAP_S = 3 * 3600;
export const STUCK = {
  temperature_c: { hours: 8, referenceMoved: 4 },
  humidity_pct: { hours: 12, referenceMoved: 25 },
  pressure_hpa: { hours: 12, referenceMoved: 4 },
} as const;

export type ReadingVariable = 'temperature_c' | 'humidity_pct' | 'pressure_hpa';
export type Certainty = 'very_likely' | 'likely' | 'possible';
/** Every finding carries the time span it was seen in (epoch seconds). */
export type ReadingFinding = { from: number; to: number; certainty: Certainty } & (
  | { kind: 'outdoor_sensor_silent'; readings: number }
  | { kind: 'dew_point_above_temperature'; readings: number; largestExcessC: number }
  | { kind: 'jump_and_back'; variable: 'temperature_c' | 'pressure_hpa'; usual: number; jumpedTo: number }
  | { kind: 'stuck_value'; variable: ReadingVariable; value: number; hours: number; referenceStation: string; referenceChange: number }
);

export type CheckName =
  | 'outdoor_sensor_silent' | 'dew_point'
  | 'temperature_jump' | 'pressure_jump'
  | 'temperature_stuck' | 'humidity_stuck' | 'pressure_stuck';
export type NotCheckedReason = 'not_reported' | 'not_enough_readings' | 'no_hourly_history';

export type ReadingCheckResult =
  | {
      status: 'ok';
      readings: number;
      from: number;
      to: number;
      findings: ReadingFinding[];
      checked: CheckName[];
      notChecked: Array<{ check: CheckName; reason: NotCheckedReason }>;
      note: string;
    }
  | { status: 'no_recent_reading' };

export const READING_CHECK_NOTE =
  'Advice for you only. It is not shown to anyone else and does not change rewards. Unusual local weather can look like a sensor problem.';

interface Reading { at: number; temperatureC: number | null; humidityPct: number | null; dewpointC: number | null; pressureHpa: number | null }

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const round1 = (n: number) => Math.round(n * 10) / 10;
const range = (values: number[]) => Math.max(...values) - Math.min(...values);

/** Chain items (core4 get_station_observations field names), oldest first, one per observation time. */
export function readingsFromItems(items: Array<Record<string, unknown>>, nowS: number): Reading[] {
  const byTime = new Map<number, Reading>();
  for (const item of items) {
    const at = num(item.observed_at);
    if (at === null || at > nowS + FUTURE_SKEW_S || byTime.has(at)) continue;
    const v = item.values && typeof item.values === 'object' ? item.values as Record<string, unknown> : {};
    byTime.set(at, { at, temperatureC: num(v.temperature_c), ...displayHumidityAndDewpoint(item), pressureHpa: num(v.pressure_hpa) });
  }
  return [...byTime.values()].sort((a, b) => a.at - b.at);
}

/** The newest excursion of one or two readings away from two neighbours that agree, or null. */
function jumpAndBack(points: Array<{ at: number; value: number }>, rule: { away: number; neighboursWithin: number }) {
  for (let end = points.length - 1; end >= 2; end -= 1) {
    for (const width of [1, 2]) {
      const start = end - width - 1;
      if (start < 0) continue;
      const before = points[start];
      const after = points[end];
      if (after.at - before.at > SPIKE_MAX_SPAN_S || Math.abs(after.value - before.value) > rule.neighboursWithin) continue;
      const usual = (before.value + after.value) / 2;
      const middle = points.slice(start + 1, end);
      const up = middle.every(p => p.value - usual >= rule.away);
      const down = middle.every(p => usual - p.value >= rule.away);
      if (!up && !down) continue;
      const jumpedTo = middle.reduce((far, p) => (Math.abs(p.value - usual) > Math.abs(far - usual) ? p.value : far), middle[0].value);
      return { from: before.at, to: after.at, usual: round1(usual), jumpedTo: round1(jumpedTo) };
    }
  }
  return null;
}

const MINE = { temperature_c: 'temperatureC', humidity_pct: 'humidityPct', pressure_hpa: 'pressureHpa' } as const;
const THEIRS = { temperature_c: 'nwsTemperatureC', humidity_pct: 'nwsHumidityPct', pressure_hpa: 'nwsBarometricHpa' } as const;

/** Values that real weather, or the end of a sensor's range, holds still for hours. */
function canRestThere(variable: ReadingVariable, value: number): boolean {
  if (variable === 'temperature_c') return Math.abs(value) <= 0.5;
  if (variable === 'humidity_pct') return value >= 95 || value <= 15;
  return false;
}

/** Is the newest hourly value unchanged for long enough while the reference moved? `null` = too little data to say. */
function stuck(samples: CompareSample[], variable: ReadingVariable, current: number | null, nowS: number): ReadingFinding | false | null {
  const rule = STUCK[variable];
  const reference = dominantReference(samples);
  const points = samples
    .filter(s => s.nwsStation === reference)
    .flatMap((s) => {
      const mine = s[MINE[variable]];
      const theirs = s[THEIRS[variable]];
      return mine !== null && theirs !== null ? [{ at: s.observedAt, mine, theirs }] : [];
    })
    .sort((a, b) => b.at - a.at);
  const newest = points[0];
  if (reference === null || !newest || nowS - newest.at > STUCK_MAX_GAP_S) return null;
  // The hourly history can lag by an hour: a value that has moved since is not stuck any more.
  if (current !== null && Math.abs(current - newest.mine) > SAME_WITHIN) return false;
  const run = [newest];
  let enoughHistory = false;
  for (const p of points.slice(1)) {
    if (run[run.length - 1].at - p.at > STUCK_MAX_GAP_S) break;
    if (Math.abs(p.mine - newest.mine) > SAME_WITHIN) { enoughHistory = true; break; }
    run.push(p);
  }
  const hours = (newest.at - run[run.length - 1].at) / 3600;
  // Most hours of the span must really have been sampled.
  if (hours < rule.hours || run.length < rule.hours * 0.75) return enoughHistory ? false : null;
  const referenceChange = range(run.map(p => p.theirs));
  if (referenceChange < rule.referenceMoved || canRestThere(variable, newest.mine)) return false;
  return {
    kind: 'stuck_value', variable, value: round1(newest.mine), hours: Math.floor(hours),
    referenceStation: reference, referenceChange: round1(referenceChange),
    from: run[run.length - 1].at, to: newest.at, certainty: 'likely',
  };
}

/**
 * Pure: the advice for one station. `samples` is null when there is no hourly history to read
 * (sampler off, or its table unavailable).
 */
export function checkReadings(items: Array<Record<string, unknown>>, samples: CompareSample[] | null, nowS: number): ReadingCheckResult {
  const readings = readingsFromItems(items, nowS);
  const newest = readings[readings.length - 1];
  if (!newest || nowS - newest.at > MAX_READING_AGE_S) return { status: 'no_recent_reading' };

  const findings: ReadingFinding[] = [];
  const checked: CheckName[] = [];
  const notChecked: Array<{ check: CheckName; reason: NotCheckedReason }> = [];
  const skip = (check: CheckName, reason: NotCheckedReason) => { notChecked.push({ check, reason }); };

  // Outdoor sensor silent: the newest run of readings with pressure and no temperature.
  if (newest.pressureHpa === null) skip('outdoor_sensor_silent', 'not_reported');
  else if (newest.temperatureC !== null) checked.push('outdoor_sensor_silent');
  else {
    let first = readings.length - 1;
    while (first > 0 && readings[first - 1].temperatureC === null && readings[first - 1].pressureHpa !== null) first -= 1;
    const run = readings.slice(first);
    const reportedBefore = readings.slice(0, first).some(r => r.temperatureC !== null)
      || (samples ?? []).some(s => s.temperatureC !== null);
    if (run.length < SILENT_MIN_READINGS || newest.at - run[0].at < SILENT_MIN_SPAN_S) skip('outdoor_sensor_silent', 'not_enough_readings');
    else if (reportedBefore) {
      checked.push('outdoor_sensor_silent');
      findings.push({ kind: 'outdoor_sensor_silent', readings: run.length, from: run[0].at, to: newest.at, certainty: 'very_likely' });
    // A station that never reported temperature may simply not measure it.
    } else skip('outdoor_sensor_silent', samples === null ? 'no_hourly_history' : 'not_reported');
  }

  const withDew = readings.flatMap(r => (r.temperatureC !== null && r.dewpointC !== null ? [{ at: r.at, excess: r.dewpointC - r.temperatureC }] : []));
  if (withDew.length === 0) skip('dew_point', 'not_reported');
  else if (withDew.length < DEW_MIN_READINGS) skip('dew_point', 'not_enough_readings');
  else {
    checked.push('dew_point');
    const wrong = withDew.filter(r => r.excess > DEW_EXCESS_C);
    if (wrong.length >= DEW_MIN_READINGS) {
      findings.push({
        kind: 'dew_point_above_temperature', readings: wrong.length, largestExcessC: round1(Math.max(...wrong.map(r => r.excess))),
        from: wrong[0].at, to: wrong[wrong.length - 1].at, certainty: 'very_likely',
      });
    }
  }

  for (const [variable, check, certainty] of [
    ['temperature_c', 'temperature_jump', 'possible'],
    ['pressure_hpa', 'pressure_jump', 'very_likely'],
  ] as const) {
    const points = readings.flatMap((r) => {
      const value = r[MINE[variable]];
      return value === null ? [] : [{ at: r.at, value }];
    });
    if (points.length === 0) { skip(check, 'not_reported'); continue; }
    if (points.length < 3) { skip(check, 'not_enough_readings'); continue; }
    checked.push(check);
    const jump = jumpAndBack(points, SPIKE[variable]);
    if (jump) findings.push({ kind: 'jump_and_back', variable, certainty, ...jump });
  }

  for (const [variable, check] of [
    ['temperature_c', 'temperature_stuck'], ['humidity_pct', 'humidity_stuck'], ['pressure_hpa', 'pressure_stuck'],
  ] as const) {
    if (samples === null || samples.length === 0) { skip(check, 'no_hourly_history'); continue; }
    if (samples.every(s => s[MINE[variable]] === null)) { skip(check, 'not_reported'); continue; }
    const found = stuck(samples, variable, newest[MINE[variable]], nowS);
    if (found === null) { skip(check, 'not_enough_readings'); continue; }
    checked.push(check);
    if (found) findings.push(found);
  }

  return { status: 'ok', readings: readings.length, from: readings[0].at, to: newest.at, findings, checked, notChecked, note: READING_CHECK_NOTE };
}
