/**
 * Bucket forecasts (epic 14): the integer bucket rule (bucket-score.ts). Pure functions, no I/O.
 * The key property: the ranked loss is proper and exact, so reporting the odds you believe does best on average.
 */
import { describe, expect, it } from '@jest/globals';
import {
  DAY_S, LOSS_SCALE, MIN_COVERED_HOURS, POINTS_MAX, PROB_TOTAL, bucketIndex, compareLoss, dailyHigh, localDayStart, scoreBuckets, validProbs, validQuestion,
  type BucketQuestion, type DayReading,
} from '../server/services/forecast-score/bucket-score';

// 5 buckets: < 10 °C | 10–11 | 11–12 | 12–13 | >= 13 °C
const Q: BucketQuestion = { lo: 1000n, width: 100n, count: 5 };
const bp = (...xs: number[]) => xs.map(BigInt);

describe('question and forecast checks', () => {
  it('accepts a sane question and refuses bad ones', () => {
    expect(validQuestion(Q)).toBe(true);
    expect(validQuestion({ ...Q, width: 0n })).toBe(false);
    expect(validQuestion({ ...Q, count: 1 })).toBe(false);
    expect(validQuestion({ ...Q, count: 17 })).toBe(false);
    expect(validQuestion({ ...Q, count: 2.5 })).toBe(false);
  });

  it('probabilities: exactly K basis-point integers summing to 10000', () => {
    expect(validProbs(Q, bp(0, 2500, 5000, 2500, 0))).toBe(true);
    expect(validProbs(Q, bp(0, 2500, 5000, 2500))).toBe(false);
    expect(validProbs(Q, bp(0, 2500, 5000, 2500, 1))).toBe(false);
    expect(validProbs(Q, bp(-1, 2501, 5000, 2500, 0))).toBe(false);
    expect(validProbs(Q, [0n, 2500n, 5000n, 2500n, 0 as unknown as bigint])).toBe(false);
  });
});

describe('buckets and the day', () => {
  it('open ends and half-open middle buckets', () => {
    expect(bucketIndex(Q, 999n)).toBe(0);
    expect(bucketIndex(Q, -5000n)).toBe(0);
    expect(bucketIndex(Q, 1000n)).toBe(1);
    expect(bucketIndex(Q, 1099n)).toBe(1);
    expect(bucketIndex(Q, 1100n)).toBe(2);
    expect(bucketIndex(Q, 1299n)).toBe(3);
    expect(bucketIndex(Q, 1300n)).toBe(4);
    expect(bucketIndex(Q, 9000n)).toBe(4);
  });

  it('local standard day from the 0.1° longitude, rounded half away from zero', () => {
    const day = 20_431; // 2025-12-09
    expect(localDayStart(0, day)).toBe(day * DAY_S);
    expect(localDayStart(-1224, day)).toBe(day * DAY_S + 8 * 3600); // San Francisco: UTC−8
    expect(localDayStart(-1050, day)).toBe(day * DAY_S + 7 * 3600); // −105.0: exactly −7
    expect(localDayStart(-75, day)).toBe(day * DAY_S + 3600); // −7.5 rounds away from zero to −1
    expect(localDayStart(74, day)).toBe(day * DAY_S); // 7.4 → 0
    expect(localDayStart(1800, day)).toBe(day * DAY_S - 12 * 3600);
    expect(() => localDayStart(1801, day)).toThrow(RangeError);
    expect(() => localDayStart(1.5, day)).toThrow(RangeError);
  });

  it('daily high over counted readings inside the day, void when too few hours are covered', () => {
    const start = 1_000_000 * 3600;
    const hourly = (n: number, v: (h: number) => bigint): DayReading[] =>
      Array.from({ length: n }, (_, h) => ({ observedAt: start + h * 3600 + 120, value: v(h), counts: true }));
    const full = hourly(24, h => BigInt(800 + h * 10));
    expect(dailyHigh(full, start)).toBe(1030n);
    // A higher reading that does not count, or falls outside the day, is ignored.
    expect(dailyHigh([...full, { observedAt: start + 3600, value: 5000n, counts: false }], start)).toBe(1030n);
    expect(dailyHigh([...full, { observedAt: start + DAY_S, value: 5000n, counts: true }], start)).toBe(1030n);
    expect(dailyHigh([...full, { observedAt: start - 1, value: 5000n, counts: true }], start)).toBe(1030n);
    // Several readings in one hour cover that hour once.
    const few = hourly(MIN_COVERED_HOURS - 1, () => 900n);
    expect(dailyHigh([...few, ...few.map(r => ({ ...r, observedAt: r.observedAt + 600 }))], start)).toBeNull();
    expect(dailyHigh(hourly(MIN_COVERED_HOURS, () => 900n), start)).toBe(900n);
  });
});

describe('scores', () => {
  it('a sure, right forecast scores full points; a sure, far-wrong one scores zero', () => {
    expect(scoreBuckets(Q, bp(0, 0, 10000, 0, 0), 1150n)).toEqual({ outcome: 2, rps: 0n, loss: 0n, brier: 0n, points: POINTS_MAX });
    const worst = scoreBuckets(Q, bp(10000, 0, 0, 0, 0), 1400n);
    expect(worst).toMatchObject({ outcome: 4, rps: 4n * PROB_TOTAL * PROB_TOTAL, brier: 2n * PROB_TOTAL * PROB_TOTAL, points: 0n });
  });

  it('closer misses lose less (RPS is ordered; Brier is not)', () => {
    const near = scoreBuckets(Q, bp(0, 0, 0, 10000, 0), 1150n);
    const far = scoreBuckets(Q, bp(10000, 0, 0, 0, 0), 1150n);
    expect(near.points).toBeGreaterThan(far.points);
    expect(near.brier).toBe(far.brier);
    expect(near).toMatchObject({ rps: PROB_TOTAL * PROB_TOTAL, points: 750_000n });
  });

  it('hand-worked example', () => {
    // p = 10/20/40/20/10 %, truth in bucket 2. P = 1000, 3000, 7000, 9000; O = 0, 0, 10000, 10000.
    // rps = 1000² + 3000² + 3000² + 1000² = 20_000_000; points = 1e6 − 2e7·1e6/4e8 = 950_000.
    // brier = 1000² + 2000² + 6000² + 2000² + 1000² = 46_000_000.
    expect(scoreBuckets(Q, bp(1000, 2000, 4000, 2000, 1000), 1100n)).toEqual({ outcome: 2, rps: 20_000_000n, loss: 20_000_000n * 360_360n / 4n, brier: 46_000_000n, points: 950_000n });
  });

  it('refuses a bad forecast', () => {
    expect(() => scoreBuckets(Q, bp(5000, 5000), 1100n)).toThrow(RangeError);
  });

  it('ranking uses the exact loss, not the rounded points', () => {
    // Both round to 1,000,000 points, but the second spread is slightly worse and must rank lower.
    const sure = scoreBuckets(Q, bp(0, 0, 10000, 0, 0), 1150n);
    const nearly = scoreBuckets(Q, bp(0, 1, 9999, 0, 0), 1150n);
    expect(nearly.points).toBe(sure.points);
    expect(nearly.loss).toBeGreaterThan(sure.loss);
    expect(compareLoss(sure, nearly)).toBeLessThan(0);
    expect(compareLoss(nearly, sure)).toBeGreaterThan(0);
    expect(compareLoss(sure, sure)).toBe(0);
    // loss = rps · LOSS_SCALE / (K − 1), exactly, for every K.
    for (let count = 2; count <= 16; count += 1) {
      const q = { lo: 1000n, width: 100n, count };
      const probs = Array.from({ length: count }, (_, i) => (i === 0 ? PROB_TOTAL - BigInt(count - 1) : 1n));
      const s = scoreBuckets(q, probs, 1000n + 100n * BigInt(count));
      expect(s.loss * BigInt(count - 1)).toBe(s.rps * LOSS_SCALE);
    }
  });

  it('near-neighbour reports never beat honest odds on expected exact loss (2 buckets, belief 0.1 %)', () => {
    const q2 = { lo: 1000n, width: 100n, count: 2 };
    const belief = [10, 9990];
    const truthIn = [500n, 1500n];
    const expectedLoss = (report: number[]) =>
      belief.reduce((acc, b, i) => acc + BigInt(b) * scoreBuckets(q2, report.map(BigInt), truthIn[i]).loss, 0n);
    const honest = expectedLoss(belief);
    for (let d = -5; d <= 5; d += 1) {
      if (d === 0) continue;
      expect(expectedLoss([10 + d, 9990 - d])).toBeGreaterThan(honest);
    }
  });

  it('honest odds earn the lowest expected loss (proper score)', () => {
    const belief = [500, 1500, 4000, 3000, 1000];
    const truthIn = [500n, 1050n, 1150n, 1250n, 1350n]; // one truth value inside each bucket
    const expected = (report: number[]) =>
      belief.reduce((acc, b, i) => acc + BigInt(b) * scoreBuckets(Q, report.map(BigInt), truthIn[i]).loss, 0n);
    const honest = expected(belief);
    const others = [
      [0, 0, 10000, 0, 0], // all-in on the most likely bucket
      [0, 1000, 5000, 4000, 0], // overconfident
      [2000, 2000, 2000, 2000, 2000], // hedged flat
      [1000, 2000, 3500, 2500, 1000], // a little flatter
      [500, 1000, 4500, 3000, 1000], // a little sharper
    ];
    for (const r of others) expect(honest).toBeLessThan(expected(r));
  });
});
