/**
 * Bucket forecasts (epic 14), integers only (pure: no I/O, no clock, no floating point).
 *
 * A bucket question asks for a station's daily high: "what will the highest temperature at station X be on
 * day D?". The answer is a probability for each of K ordered buckets, so a forecaster says how sure they are,
 * not just one number. It is scored with the ranked probability score (RPS), a proper score: a forecaster
 * expects the most points by reporting the odds they really believe. Points only; nothing is paid or staked.
 *
 * THE RULE
 *
 * Values are fixed-point integers in 0.01 °C (the practice-score units). Probabilities are basis points.
 *
 * 1. Question (validQuestion). `lo` and `width` are in 0.01 °C, width > 0; `count` = K buckets,
 *    MIN_BUCKETS..=MAX_BUCKETS. The K − 1 edges are e_j = lo + j·width (j = 0..K−2). Bucket 0 is v < e_0
 *    (open below), bucket i (1..K−2) is e_{i−1} <= v < e_i, bucket K−1 is v >= e_{K−2} (open above).
 *    The server sets the buckets per question, so everyone on a question is scored on the same buckets.
 * 2. Forecast (validProbs). Exactly K integers, each 0..=10000, summing to exactly 10000.
 * 3. Day (localDayStart). The day is the station's local standard day by longitude, with no time zone table:
 *    offset hours = lon / 15 rounded half away from zero, from the longitude in tenths of a degree (the 0.1°
 *    coarse position), so |offset| <= 12. Day D (UTC day number) starts at D·86400 − offset·3600.
 * 4. Truth (dailyHigh). Over readings that count (the caller applies practice-score rule 3) and were observed
 *    in [dayStart, dayStart + 86400): the highest value. The question is void (no points for anyone) when
 *    fewer than MIN_COVERED_HOURS distinct hours of the day hold a counted reading.
 * 5. Outcome (bucketIndex). The bucket the truth falls in, by rule 1.
 * 6. Scores, with P_k = p_0 + … + p_k and O_k = 10000 if k >= outcome else 0:
 *      rps    = Σ_{k=0}^{K−2} (P_k − O_k)²                      0 ..= (K−1)·10000²
 *      brier  = Σ_{i=0}^{K−1} (p_i − 10000·[i = outcome])²      0 ..= 2·10000²   (shown, not ranked)
 *      loss   = rps · LOSS_SCALE / (K−1)                        exact: LOSS_SCALE = lcm(1..15) = 360360  (RANKED)
 *      points = 1_000_000 − rps · 1_000_000 / ((K−1)·10000²)    0 ..= 1_000_000  (DISPLAY ONLY)
 * 7. Ranking (compareLoss). Lower loss ranks higher; totals add loss exactly. `loss` is rps times a constant
 *    that depends only on the question (never on the outcome), with no rounding, so it is exactly as proper as
 *    RPS: the honest report has the lowest expected loss. `points` is rounded per outcome, and rounding can
 *    reward a report one basis point away from the truth (2 buckets, belief [10, 9990]: [9, 9991] has higher
 *    expected rounded points), so points are never ranked or summed for ranking.
 *
 * Integer division truncates toward zero. Widths: (K−1)·10000² <= 15·10^8; rps·10^6 <= 1.5·10^15;
 * loss <= 360360·10^8 ≈ 3.6·10^13 per question, so 250,000 summed questions stay below 2^63.
 */

export const PROB_TOTAL = 10_000n;
export const MIN_BUCKETS = 2;
export const MAX_BUCKETS = 16;
export const POINTS_MAX = 1_000_000n;
export const DAY_S = 86_400;
export const MIN_COVERED_HOURS = 18;
/** lcm(1..=MAX_BUCKETS−1): every K−1 divides it, so loss is an exact integer. */
export const LOSS_SCALE = 360_360n;

export interface BucketQuestion {
  /** Lower edge of bucket 1, in 0.01 °C. */
  lo: bigint;
  /** Bucket width, in 0.01 °C (100 = 1 °C). */
  width: bigint;
  /** Number of buckets K, including the two open ends. */
  count: number;
}

/** Rule 1. */
export function validQuestion(q: BucketQuestion): boolean {
  return typeof q?.lo === 'bigint' && typeof q.width === 'bigint' && q.width > 0n
    && Number.isInteger(q.count) && q.count >= MIN_BUCKETS && q.count <= MAX_BUCKETS;
}

/** Rule 2. */
export function validProbs(q: BucketQuestion, probs: ReadonlyArray<bigint>): boolean {
  if (!validQuestion(q) || !Array.isArray(probs) || probs.length !== q.count) return false;
  let sum = 0n;
  for (const p of probs) {
    if (typeof p !== 'bigint' || p < 0n || p > PROB_TOTAL) return false;
    sum += p;
  }
  return sum === PROB_TOTAL;
}

/** Rule 3: start of UTC day number `utcDay` in the station's local standard time, in unix seconds. */
export function localDayStart(lonTenths: number, utcDay: number): number {
  if (!Number.isInteger(lonTenths) || lonTenths < -1800 || lonTenths > 1800) throw new RangeError('lonTenths must be an integer in -1800..=1800');
  if (!Number.isInteger(utcDay)) throw new RangeError('utcDay must be an integer');
  const offset = Math.sign(lonTenths) * Math.floor((Math.abs(lonTenths) + 75) / 150);
  return utcDay * DAY_S - offset * 3600;
}

/** A reading for rule 4: `counts` is practice-score rule 3 (quorum, not synthetic, in range), decided by the caller. */
export interface DayReading { observedAt: number; value: bigint; counts: boolean }

/** Rule 4: the day's high, or null (void) when too few hours are covered. */
export function dailyHigh(readings: ReadonlyArray<DayReading>, dayStart: number): bigint | null {
  const hours = new Set<number>();
  let high: bigint | null = null;
  for (const r of readings) {
    if (!r || r.counts !== true || typeof r.value !== 'bigint' || !Number.isInteger(r.observedAt)) continue;
    if (r.observedAt < dayStart || r.observedAt >= dayStart + DAY_S) continue;
    hours.add(Math.floor((r.observedAt - dayStart) / 3600));
    if (high === null || r.value > high) high = r.value;
  }
  return hours.size >= MIN_COVERED_HOURS ? high : null;
}

/** Rule 5. */
export function bucketIndex(q: BucketQuestion, value: bigint): number {
  if (!validQuestion(q)) throw new RangeError('invalid bucket question');
  if (value < q.lo) return 0;
  const i = (value - q.lo) / q.width + 1n;
  const last = BigInt(q.count - 1);
  return Number(i > last ? last : i);
}

export interface BucketScore {
  outcome: number;
  rps: bigint;
  /** Exact, comparable across questions: rank and sum this. */
  loss: bigint;
  brier: bigint;
  /** Rounded, for display only: never rank on it. */
  points: bigint;
}

/** Rule 7: negative when `a` ranks above `b` (lower loss). */
export function compareLoss(a: Pick<BucketScore, 'loss'>, b: Pick<BucketScore, 'loss'>): number {
  return a.loss < b.loss ? -1 : a.loss > b.loss ? 1 : 0;
}

/** Rule 6. */
export function scoreBuckets(q: BucketQuestion, probs: ReadonlyArray<bigint>, truth: bigint): BucketScore {
  if (!validProbs(q, probs)) throw new RangeError('invalid bucket forecast');
  const outcome = bucketIndex(q, truth);
  let cum = 0n;
  let rps = 0n;
  let brier = 0n;
  for (let k = 0; k < q.count; k += 1) {
    const p = probs[k];
    const hit = k === outcome ? PROB_TOTAL : 0n;
    brier += (p - hit) * (p - hit);
    if (k < q.count - 1) {
      cum += p;
      const o = k >= outcome ? PROB_TOTAL : 0n;
      rps += (cum - o) * (cum - o);
    }
  }
  const rpsMax = BigInt(q.count - 1) * PROB_TOTAL * PROB_TOTAL;
  const loss = rps * (LOSS_SCALE / BigInt(q.count - 1));
  return { outcome, rps, loss, brier, points: POINTS_MAX - (rps * POINTS_MAX) / rpsMax };
}
