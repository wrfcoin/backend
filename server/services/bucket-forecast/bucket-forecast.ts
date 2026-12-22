/**
 * Bucket forecasts (epic 14, Tony approved 2026-12-10). Settings and pure logic; no I/O.
 *
 * Each open station gets one question per local day: "highest temperature at <alias> on D?". The question is
 * made during day D−1 with BUCKET_COUNT buckets of BUCKET_WIDTH_FP, centred on the station's last settled
 * daily high, and closes at the start of day D (+ CLOSE_OFFSET_S). A forecaster gives a chance per bucket
 * (basis points, sum 10000); they may change it until the question closes. After day D ends (+ SETTLE_DELAY_S
 * for readings to land) the high is read from the station's own chain readings and every forecast is scored
 * (bucket-score.ts: rank on the exact loss, points for display). Points only; nothing is paid or staked.
 *
 * OWNER SETTINGS (one place each, so Tony can change them; recommendations from 2026-12-10, questions 8-10):
 *   - BUCKET_WIDTH_FP / BUCKET_COUNT / DISPLAY_UNIT: score in 1 °C buckets, show °F labels first (Q8).
 *   - BUCKET_FORECAST_WALLET_SCHEMES (env, default DEFAULT_WALLET_SCHEMES): 12-word and passkey wallets (Q9).
 *   - CLOSE_OFFSET_S: entries close at the start of the station's local day (Q10).
 *   - BUCKET_FORECAST_STATIONS (env): station ids or aliases that get questions; empty = none.
 *   - BUCKET_FORECASTS_ENABLED (env): everything is off (404, no job) unless 'true'.
 */
import {
  DAY_S, LOSS_SCALE, MAX_BUCKETS, MIN_BUCKETS, PROB_TOTAL, compareLoss, localDayStart, validProbs, type BucketQuestion,
} from '../forecast-score/bucket-score.js';

export const BUCKET_WIDTH_FP = 100n;
export const BUCKET_COUNT = 8;
export const DISPLAY_UNIT: 'F' | 'C' = 'F';
export const DEFAULT_WALLET_SCHEMES = ['ed25519', 'passkey'] as const;
export const KNOWN_WALLET_SCHEMES = ['ed25519', 'session_key', 'passkey'] as const;
export const CLOSE_OFFSET_S = 0;
/** Readings observed late in the day need time to land and reach quorum (the practice-score margin). */
export const SETTLE_DELAY_S = 35 * 60;
/** A forecaster needs this many settled forecasts in the window to be ranked. */
export const LEADERBOARD_MIN_FORECASTS = 3;
export const LEADERBOARD_WINDOWS = [7, 30] as const;
/** When the day before is void, a question may be centred on a settled high at most this many days old. */
export const CENTRE_LOOKBACK_DAYS = 7;

export const bucketForecastsEnabled = () => process.env.BUCKET_FORECASTS_ENABLED === 'true';

export type WalletScheme = typeof KNOWN_WALLET_SCHEMES[number];

/** Wallet kinds allowed to play. Unknown names are dropped; an empty or unset value means the default. */
export function walletSchemes(raw: string | undefined = process.env.BUCKET_FORECAST_WALLET_SCHEMES): WalletScheme[] {
  const picked = String(raw ?? '').split(',').map((s) => s.trim()).filter((s): s is WalletScheme => (KNOWN_WALLET_SCHEMES as readonly string[]).includes(s));
  return picked.length > 0 ? [...new Set(picked)] : [...DEFAULT_WALLET_SCHEMES];
}

/** Station ids or aliases listed in BUCKET_FORECAST_STATIONS. */
export function openStationEntries(raw: string | undefined = process.env.BUCKET_FORECAST_STATIONS): string[] {
  return [...new Set(String(raw ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0 && s.length <= 128))];
}

export const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
export const ALIAS_RE = /^st_[0-9a-f]{12}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Longitude in degrees -> tenths (the 0.1° coarse position), or null. */
export function lonTenths(longitude: unknown): number | null {
  const n = typeof longitude === 'string' ? Number(longitude) : longitude;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < -180 || n > 180) return null;
  return Math.round(n * 10);
}

/** The station's local day number at `nowSec` (bucket-score.ts rule 3). */
export function localDayAt(lon: number, nowSec: number): number {
  const start0 = localDayStart(lon, 0);
  return Math.floor((nowSec - start0) / DAY_S);
}

export const dayIso = (day: number) => new Date(day * DAY_S * 1000).toISOString().slice(0, 10);

/** 'YYYY-MM-DD' -> day number, or null. */
export function dayFromIso(value: unknown): number | null {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ms) || dayIso(ms / 1000 / DAY_S) !== value) return null;
  return ms / 1000 / DAY_S;
}

/** Floor to a multiple of `width` (also for negative values). */
export function floorTo(value: bigint, width: bigint): bigint {
  return value - (((value % width) + width) % width);
}

/** Buckets for a question centred on `high`: `high` falls in bucket count/2 (rule 1 of bucket-score.ts). */
export function questionAround(high: bigint, count = BUCKET_COUNT, width = BUCKET_WIDTH_FP): BucketQuestion {
  if (!Number.isInteger(count) || count < MIN_BUCKETS || count > MAX_BUCKETS || width <= 0n) throw new RangeError('bad bucket settings');
  const centre = Math.floor(count / 2);
  return { lo: floorTo(high, width) - BigInt(centre - 1) * width, width, count };
}

export interface QuestionTimes { dayStart: number; closesAt: number; settleAfter: number }
export function questionTimes(lon: number, day: number): QuestionTimes {
  const dayStart = localDayStart(lon, day);
  return { dayStart, closesAt: dayStart + CLOSE_OFFSET_S, settleAfter: dayStart + DAY_S + SETTLE_DELAY_S };
}

// ---------------------------------------------------------------------------------------------------
// Labels: scored in 0.01 °C; shown in °F first (DISPLAY_UNIT) with °C beside it.
// ---------------------------------------------------------------------------------------------------

/** 0.01 °C -> '12.5' (no float). */
export const fpToC = (fp: bigint) => {
  const neg = fp < 0n;
  const a = neg ? -fp : fp;
  const whole = a / 100n;
  const frac = a % 100n;
  const text = frac === 0n ? `${whole}` : `${whole}.${frac.toString().padStart(2, '0').replace(/0$/, '')}`;
  return neg ? `-${text}` : text;
};
/** °F with one decimal, rounded half away from zero, from 0.01 °C. */
export function fpToF(fp: bigint): string {
  // F = C·9/5 + 32  ->  tenths of °F = (fp·9/5 + 3200) / 10 = (fp·9 + 16000) / 50
  const num = fp * 9n + 16000n;
  const tenths = num >= 0n ? (num + 25n) / 50n : -((-num + 25n) / 50n);
  const neg = tenths < 0n;
  const a = neg ? -tenths : tenths;
  return `${neg ? '-' : ''}${a / 10n}.${a % 10n}`;
}

export interface BucketLabel { index: number; fromFp: string | null; toFp: string | null; labelC: string; labelF: string }

export function bucketLabels(q: BucketQuestion): BucketLabel[] {
  const out: BucketLabel[] = [];
  for (let i = 0; i < q.count; i += 1) {
    const from = i === 0 ? null : q.lo + BigInt(i - 1) * q.width;
    const to = i === q.count - 1 ? null : q.lo + BigInt(i) * q.width;
    const c = from === null ? `below ${fpToC(to as bigint)} °C` : to === null ? `${fpToC(from)} °C or above` : `${fpToC(from)} to ${fpToC(to)} °C`;
    const f = from === null ? `below ${fpToF(to as bigint)} °F` : to === null ? `${fpToF(from)} °F or above` : `${fpToF(from)} to ${fpToF(to)} °F`;
    out.push({ index: i, fromFp: from === null ? null : from.toString(), toFp: to === null ? null : to.toString(), labelC: c, labelF: f });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------------

export type Fail = { ok: false; status: number; code: string; message: string };
const fail = (status: number, code: string, message: string): Fail => ({ ok: false, status, code, message });

export interface ForecastInput { stationAlias: string; day: number; probs: bigint[] }

/** Shape only; the question's own bucket count is checked against it by the caller (validProbs). */
export function parseForecastInput(body: any): { ok: true; value: ForecastInput } | Fail {
  if (!body || typeof body !== 'object') return fail(400, 'VALIDATION_ERROR', 'Send stationAlias, day and probs.');
  if (typeof body.stationAlias !== 'string' || !ALIAS_RE.test(body.stationAlias)) return fail(400, 'VALIDATION_ERROR', 'stationAlias must look like st_ and 12 hex characters.');
  const day = dayFromIso(body.day);
  if (day === null) return fail(400, 'VALIDATION_ERROR', 'day must be YYYY-MM-DD.');
  const raw = body.probs;
  if (!Array.isArray(raw) || raw.length < MIN_BUCKETS || raw.length > MAX_BUCKETS || !raw.every((p) => Number.isInteger(p) && p >= 0 && p <= Number(PROB_TOTAL))) {
    return fail(400, 'VALIDATION_ERROR', 'probs must be whole basis points (0 to 10000), one per bucket.');
  }
  return { ok: true, value: { stationAlias: body.stationAlias, day, probs: raw.map((p: number) => BigInt(p)) } };
}

export function probsFitQuestion(q: BucketQuestion, probs: bigint[]): boolean {
  return validProbs(q, probs);
}

// ---------------------------------------------------------------------------------------------------
// Leaderboard: mean exact loss per settled forecast (lower first), compared by cross-multiplication.
// ---------------------------------------------------------------------------------------------------

export interface ScoredEntry { forecaster: string; loss: bigint; points: number; day?: string }
export interface LeaderRow { forecaster: string; forecasts: number; lossSum: bigint; pointsSum: number }

export function rankLeaders(entries: ReadonlyArray<ScoredEntry>, minForecasts = LEADERBOARD_MIN_FORECASTS): LeaderRow[] {
  const by = new Map<string, LeaderRow>();
  for (const e of entries) {
    const row = by.get(e.forecaster) ?? { forecaster: e.forecaster, forecasts: 0, lossSum: 0n, pointsSum: 0 };
    row.forecasts += 1;
    row.lossSum += e.loss;
    row.pointsSum += e.points;
    by.set(e.forecaster, row);
  }
  return [...by.values()].filter((r) => r.forecasts >= minForecasts).sort((a, b) => {
    const left = a.lossSum * BigInt(b.forecasts);
    const right = b.lossSum * BigInt(a.forecasts);
    if (left !== right) return left < right ? -1 : 1;
    if (a.forecasts !== b.forecasts) return b.forecasts - a.forecasts;
    return a.forecaster < b.forecaster ? -1 : a.forecaster > b.forecaster ? 1 : 0;
  });
}

/** With `order=recent`, a forecast counts half as much for each full RECENT_HALF_DAYS of its age. */
export const RECENT_HALF_DAYS = 7;

/**
 * The same leaderboard with recent results counting more: weighted mean exact loss, lower first.
 * Weights are whole numbers (powers of two), so the order is exact. A weight depends only on the
 * question's day, never on the outcome, so an honest forecast still has the lowest expected loss.
 */
export function rankLeadersRecent(
  entries: ReadonlyArray<ScoredEntry & { day: string }>, today: number, minForecasts = LEADERBOARD_MIN_FORECASTS,
): LeaderRow[] {
  const steps = (day: string) => Math.max(0, Math.floor((today - dayFromIso(day)!) / RECENT_HALF_DAYS));
  const usable = entries.filter((e) => dayFromIso(e.day) !== null);
  const oldest = usable.reduce((n, e) => Math.max(n, steps(e.day)), 0);
  const rows = rankLeaders(usable, minForecasts);
  const weighted = new Map(rows.map((r) => [r.forecaster, { loss: 0n, weight: 0n }]));
  for (const e of usable) {
    const w = weighted.get(e.forecaster);
    if (!w) continue;
    const weight = 1n << BigInt(oldest - steps(e.day));
    w.loss += e.loss * weight;
    w.weight += weight;
  }
  // rankLeaders already put ties in their usual order, and sort is stable.
  return rows.sort((a, b) => {
    const [x, y] = [weighted.get(a.forecaster)!, weighted.get(b.forecaster)!];
    const [left, right] = [x.loss * y.weight, y.loss * x.weight];
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

export { DAY_S, LOSS_SCALE, compareLoss };
