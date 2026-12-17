/**
 * Bucket forecast job (epic 14): settles questions whose day has ended and opens tomorrow's questions.
 *
 * Per open station, each pass:
 *   1. Open questions for days before the station's local today, once day end + SETTLE_DELAY_S has passed on
 *      the chain tip: read the day's high (below), then score every forecast (bucket-score.ts) and mark the
 *      question settled, or void (no points) when fewer than MIN_COVERED_HOURS hours had a counted reading.
 *   2. If tomorrow has no question yet: centre one on yesterday's high (read now if needed), else on the newest
 *      settled high of the last CENTRE_LOOKBACK_DAYS days, else make none (no data, no question).
 *
 * The day's high comes from the station's own chain readings: readings that landed in blocks whose time is in
 * [day start, day end + SETTLE_DELAY_S), observed inside the day, counted by the practice-score reading rule
 * (quorum, not synthetic, in range). Each station-day is read once and kept (bucket_station_days).
 *
 * Node reads are paced on the clock every node-reading job shares (node-read-pacer.ts): at most
 * BUCKET_FORECAST_READS_PER_MIN (default 10, never above NODE_JOB_READS_PER_MIN) a minute, and at most
 * MAX_DAYS_READ_PER_PASS station-days a pass. A 429 ends the pass. Logs carry counts only.
 *
 * OFF unless BUCKET_FORECASTS_ENABLED=true. Needs migration 0049_bucket_forecasts and WRFCOIN_READER_TOKEN.
 */
import type { Core4Get } from '../forecast-commit-record.js';
import { chainTip, firstHeightAtOrAfter, stationReadings, type Query } from '../forecast-verification/observed-verification.js';
import { nodeJobReadsPerMinute, processNodeReadClock, reserveNodeReads, type NodeReadClock } from '../node-read-pacer.js';
import { countsAsReading, numberToFixedPoint } from '../forecast-score/practice-score.js';
import { DAY_S, MIN_COVERED_HOURS, bucketIndex, dailyHigh, scoreBuckets, type DayReading } from '../forecast-score/bucket-score.js';
import {
  CENTRE_LOOKBACK_DAYS, SETTLE_DELAY_S, bucketForecastsEnabled, dayIso, localDayAt, openStationEntries, questionAround, questionTimes,
} from './bucket-forecast.js';
import { sqlBucketStore, type BucketStore, type OpenStation, type StationDay } from './bucket-forecast-store.js';

export const DEFAULT_READS_PER_MIN = 10;
export const MAX_DAYS_READ_PER_PASS = 2;
const UNSETTLED_PER_STATION = 3;
const HEIGHTS_PER_CALL = 64;

export function readsPerMinute(raw: string | undefined = process.env.BUCKET_FORECAST_READS_PER_MIN, ceiling: number = nodeJobReadsPerMinute()): number {
  const n = Number(raw);
  return Math.min(Number.isInteger(n) && n >= 1 && n <= 60 ? n : DEFAULT_READS_PER_MIN, ceiling);
}

class NodeBusy extends Error { constructor() { super('node read limit'); } }

export interface PassDeps {
  store: BucketStore; get: Core4Get; nowSec: number; stations: OpenStation[];
  readsPerMin?: number; clock?: NodeReadClock; now?: () => number; sleep?: (ms: number) => Promise<void>; maxDaysRead?: number;
}
export interface PassCounts { settled: number; voided: number; created: number; daysRead: number; failed: number; nodeReads: number; nodeBusy: boolean }

/**
 * The station's high over the window [dayStart, dayStart + 1 day) from chain readings, or 'not_yet' while the
 * tip is before the window end + SETTLE_DELAY_S. `day` is only the label stored with it.
 */
export async function readStationDay(get: Core4Get, stationId: string, dayStart: number, day: string): Promise<StationDay | 'not_yet'> {
  const settleAfter = dayStart + DAY_S + SETTLE_DELAY_S;
  const tip = await chainTip(get);
  if (tip.time < settleAfter) return 'not_yet';
  const from = await firstHeightAtOrAfter(get, dayStart, tip);
  const to = (await firstHeightAtOrAfter(get, settleAfter, tip)) - 1;
  const readings: DayReading[] = [];
  if (from <= to) {
    const calls = Math.ceil((to - from + 1) / HEIGHTS_PER_CALL) * 4 + 4;
    for (const r of await stationReadings(get, stationId, from, to, calls)) {
      const value = numberToFixedPoint(r.values.temperature_c);
      if (value === null) continue;
      readings.push({ observedAt: r.observedAt, value, counts: countsAsReading('temperature_c', { value, hasQuorum: r.hasQuorum, provenance: r.provenanceClass }) });
    }
  }
  const hours = new Set(readings.filter((r) => r.counts && r.observedAt >= dayStart && r.observedAt < dayStart + DAY_S)
    .map((r) => Math.floor((r.observedAt - dayStart) / 3600))).size;
  const high = dailyHigh(readings, dayStart);
  return { stationId, dayStart, day, status: high === null ? 'void' : 'settled', highFp: high, coveredHours: hours };
}

export async function runBucketPass(deps: PassDeps): Promise<PassCounts> {
  const counts: PassCounts = { settled: 0, voided: 0, created: 0, daysRead: 0, failed: 0, nodeReads: 0, nodeBusy: false };
  const perMin = deps.readsPerMin ?? readsPerMinute();
  const clock = deps.clock ?? { nextReadAt: 0 };
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxDays = deps.maxDaysRead ?? MAX_DAYS_READ_PER_PASS;
  const get: Core4Get = async (path, q) => {
    if (counts.nodeBusy) throw new NodeBusy();
    await reserveNodeReads(clock, 1, perMin, now, sleep);
    counts.nodeReads += 1;
    const reply = await deps.get(path, q);
    if (reply.status === 429) { counts.nodeBusy = true; throw new NodeBusy(); }
    return reply;
  };
  const { store, nowSec } = deps;

  /** The persisted result for this window, else read and persist it (within the pass budget), else null. */
  const dayFor = async (stationId: string, dayStart: number, day: string): Promise<StationDay | null> => {
    const kept = await store.stationDay(stationId, dayStart);
    if (kept) return kept;
    if (nowSec < dayStart + DAY_S + SETTLE_DELAY_S || counts.daysRead >= maxDays) return null;
    const read = await readStationDay(get, stationId, dayStart, day);
    if (read === 'not_yet') return null;
    counts.daysRead += 1;
    // First write wins: settle on what was persisted, which may be another worker's result.
    return store.saveStationDay(read, nowSec);
  };

  for (const station of deps.stations) {
    if (counts.nodeBusy) break;
    try {
      const today = localDayAt(station.lonTenths, nowSec);
      // Each question settles over the window it advertised (its stored day_start), whatever the station's
      // longitude is now.
      for (const q of await store.unsettled(station.stationId, nowSec - DAY_S - SETTLE_DELAY_S, UNSETTLED_PER_STATION)) {
        const d = await dayFor(station.stationId, q.dayStart, q.day);
        if (!d) continue;
        if (d.status === 'void' || d.highFp === null) {
          if (await store.settle(station.stationId, q.day, { status: 'void' }, nowSec)) counts.voided += 1;
          continue;
        }
        const question = { lo: q.loFp, width: q.widthFp, count: q.count };
        const outcome = bucketIndex(question, d.highFp);
        const scores = [];
        for (const f of await store.forecastsFor(station.stationId, q.day)) {
          const s = scoreBuckets(question, f.probs, d.highFp);
          scores.push({ forecaster: f.forecaster, rps: s.rps, loss: s.loss, brier: s.brier, points: Number(s.points) });
        }
        if (await store.settle(station.stationId, q.day, { status: 'settled', highFp: d.highFp, outcome, scores }, nowSec)) counts.settled += 1;
      }

      const tomorrow = today + 1;
      if (!(await store.question(station.stationId, dayIso(tomorrow)))) {
        // Centring only: yesterday in the station's current local day.
        const prev = await dayFor(station.stationId, questionTimes(station.lonTenths, today - 1).dayStart, dayIso(today - 1));
        const high = prev?.status === 'settled' && prev.highFp !== null
          ? prev.highFp
          : await store.latestHigh(station.stationId, questionTimes(station.lonTenths, today - CENTRE_LOOKBACK_DAYS).dayStart, questionTimes(station.lonTenths, today).dayStart);
        if (high !== null) {
          const b = questionAround(high);
          const t = questionTimes(station.lonTenths, tomorrow);
          const made = await store.insertQuestion({
            stationId: station.stationId, stationAlias: station.stationAlias, day: dayIso(tomorrow), lonTenths: station.lonTenths,
            dayStart: t.dayStart, closesAt: t.closesAt, loFp: b.lo, widthFp: b.width, count: b.count,
          }, nowSec);
          if (made) counts.created += 1;
        }
      }
    } catch (e) {
      if (e instanceof NodeBusy) break;
      counts.failed += 1;
    }
  }
  return counts;
}

type Logger = { info: (m: string, meta?: object) => void; warn: (m: string, meta?: object) => void };
const DEFAULT_INTERVAL_MS = 10 * 60_000;

export async function startBucketForecastJob(deps: { query?: Query; get?: Core4Get; now?: () => number; logger?: Logger } = {}): Promise<boolean> {
  if (!bucketForecastsEnabled()) return false;
  const raw = Number(process.env.BUCKET_FORECAST_INTERVAL_MS);
  const intervalMs = Number.isInteger(raw) && raw >= 60_000 ? raw : DEFAULT_INTERVAL_MS;
  const job = await import('../forecast-verification/observed-verification-job.js');
  const store = sqlBucketStore(deps.query ?? await job.defaultQuery());
  const get = deps.get ?? await job.defaultCore4Get();
  const now = deps.now ?? Date.now;
  let running = false;
  const tick = () => {
    if (running || !bucketForecastsEnabled()) return;
    running = true;
    store.stations(openStationEntries())
      .then((stations) => runBucketPass({ store, get, nowSec: Math.floor(now() / 1000), stations, clock: processNodeReadClock, now }))
      .then((c) => { if (c.settled + c.voided + c.created + c.failed > 0 || c.nodeBusy) deps.logger?.info('bucket forecasts: pass', c); })
      .catch(() => deps.logger?.warn('bucket forecasts: pass failed (details withheld)'))
      .finally(() => { running = false; });
  };
  setTimeout(tick, 60_000).unref?.();
  setInterval(tick, intervalMs).unref?.();
  deps.logger?.info('bucket forecasts: job started', { intervalMs });
  return true;
}

export { MIN_COVERED_HOURS, SETTLE_DELAY_S };
