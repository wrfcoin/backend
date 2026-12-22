/**
 * Bucket forecasts (epic 14): settings and pure logic, the routes over an in-memory store, the settle job over a
 * fake chain, and the PostgreSQL store on a real database (BACKFILL_TEST_PG_URL, as in CI).
 * Points only: nothing is paid. Chances are never shown to anyone but their author.
 */
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { DAY_S, localDayStart, scoreBuckets } from '../server/services/forecast-score/bucket-score';
import {
  BUCKET_COUNT, CLOSE_OFFSET_S, DEFAULT_WALLET_SCHEMES, LEADERBOARD_MIN_FORECASTS, SETTLE_DELAY_S, bucketLabels, dayFromIso, dayIso, floorTo, fpToF,
  localDayAt, lonTenths, openStationEntries, parseForecastInput, questionAround, questionTimes, rankLeaders, rankLeadersRecent, walletSchemes,
} from '../server/services/bucket-forecast/bucket-forecast';
import type { BucketStore, Question, StationDay, StoredForecast, OpenStation } from '../server/services/bucket-forecast/bucket-forecast-store';
import { sqlBucketStore } from '../server/services/bucket-forecast/bucket-forecast-store';
import { runBucketPass } from '../server/services/bucket-forecast/bucket-settle-job';
import { createBucketForecastRouter } from '../server/routes/bucket-forecast-routes';

const STATION = 'PWS-TEST-0001';
const ALIAS = 'st_0123456789ab';
const LON = -930; // −93.0°: local standard day starts at 06:00 UTC
const D0 = 20_500; // 2026-02-16
const START = localDayStart(LON, D0);
const ST: OpenStation = { stationId: STATION, stationAlias: ALIAS, lonTenths: LON };
const W1 = `0x${'a1'.repeat(20)}`;
const W2 = `0x${'b2'.repeat(20)}`;
const W3 = `0x${'c3'.repeat(20)}`;
const bp = (...xs: number[]) => xs.map(BigInt);

// ---------------------------------------------------------------------------------------------------
describe('settings and pure logic', () => {
  it('wallet kinds: default 12-word + passkey; unknown names dropped', () => {
    expect(walletSchemes(undefined)).toEqual(['ed25519', 'passkey']);
    expect(walletSchemes('')).toEqual([...DEFAULT_WALLET_SCHEMES]);
    expect(walletSchemes('passkey, evm ,passkey')).toEqual(['passkey']);
    expect(walletSchemes('evm')).toEqual(['ed25519', 'passkey']);
    expect(openStationEntries(' a, ,b,a ')).toEqual(['a', 'b']);
  });

  it('longitude, local day and ISO days', () => {
    expect(lonTenths(-92.96)).toBe(-930);
    expect(lonTenths('181')).toBeNull();
    expect(lonTenths(null)).toBeNull();
    expect(START).toBe(D0 * DAY_S + 6 * 3600);
    expect(localDayAt(LON, START)).toBe(D0);
    expect(localDayAt(LON, START - 1)).toBe(D0 - 1);
    expect(dayIso(D0)).toBe('2026-02-16');
    expect(dayFromIso('2026-02-16')).toBe(D0);
    for (const bad of ['2026-02-30', '2026-2-16', 20500, null]) expect(dayFromIso(bad)).toBeNull();
    expect(questionTimes(LON, D0)).toEqual({ dayStart: START, closesAt: START + CLOSE_OFFSET_S, settleAfter: START + DAY_S + SETTLE_DELAY_S });
  });

  it('questions are centred: the last high lands in bucket count/2, also below zero', () => {
    expect(floorTo(-250n, 100n)).toBe(-300n);
    expect(floorTo(1230n, 100n)).toBe(1200n);
    for (const high of [1230n, 1200n, 1299n, -250n, 0n, -1n]) {
      const q = questionAround(high);
      expect(q.count).toBe(BUCKET_COUNT);
      expect(scoreBuckets(q, [10_000n, ...Array(q.count - 1).fill(0n)], high).outcome).toBe(BUCKET_COUNT / 2);
    }
  });

  it('labels: °F first with exact conversion, open ends', () => {
    const labels = bucketLabels({ lo: 1000n, width: 100n, count: 4 });
    expect(labels.map((l) => l.labelF)).toEqual(['below 50.0 °F', '50.0 to 51.8 °F', '51.8 to 53.6 °F', '53.6 °F or above']);
    expect(labels.map((l) => l.labelC)).toEqual(['below 10 °C', '10 to 11 °C', '11 to 12 °C', '12 °C or above']);
    expect(fpToF(-50n)).toBe('31.1');
    expect(fpToF(-1778n)).toBe('0.0');
    expect(fpToF(-2000n)).toBe('-4.0');
  });

  it('input shape', () => {
    expect(parseForecastInput({ stationAlias: ALIAS, day: '2026-02-17', probs: [5000, 5000] })).toMatchObject({ ok: true, value: { day: D0 + 1, probs: [5000n, 5000n] } });
    for (const body of [null, { stationAlias: 'x', day: '2026-02-17', probs: [10000, 0] }, { stationAlias: ALIAS, day: 'tomorrow', probs: [10000, 0] },
      { stationAlias: ALIAS, day: '2026-02-17', probs: [0.5, 9999.5] }, { stationAlias: ALIAS, day: '2026-02-17', probs: [10001, -1] },
      { stationAlias: ALIAS, day: '2026-02-17', probs: [10000] }]) {
      expect(parseForecastInput(body)).toMatchObject({ ok: false, status: 400 });
    }
  });

  it('leaderboard: mean exact loss, minimum count, more forecasts break a tie', () => {
    const e = (forecaster: string, loss: number, points = 0) => ({ forecaster, loss: BigInt(loss), points });
    const rows = rankLeaders([
      e(W1, 10), e(W1, 10), e(W1, 13), // mean 11
      e(W2, 11), e(W2, 11), e(W2, 11), e(W2, 11), // mean 11, more forecasts
      e(W3, 1), e(W3, 1), // too few
    ]);
    expect(rows.map((r) => r.forecaster)).toEqual([W2, W1]);
    expect(LEADERBOARD_MIN_FORECASTS).toBe(3);
    // Exact: above 2^53 a float mean of (3x + 1) / 3 equals x, so a float sort would tie and put W1 first by address.
    const x = 2n ** 55n;
    const big = (forecaster: string, loss: bigint) => ({ forecaster, loss, points: 0 });
    expect(Number(3n * x + 1n) / 3).toBe(Number(x));
    const exact = rankLeaders([big(W1, x), big(W1, x), big(W1, x + 1n), big(W2, x), big(W2, x), big(W2, x)]);
    expect(exact.map((r) => r.forecaster)).toEqual([W2, W1]);
  });

  it('recent order: results count half as much for each full week of age, exactly', () => {
    const e = (forecaster: string, loss: bigint, age: number) => ({ forecaster, loss, points: 0, day: dayIso(D0 - age) });
    const improving = [e(W1, 0n, 1), e(W1, 90n, 15), e(W1, 90n, 16)]; // plain mean 60; weighted (0*4 + 90 + 90) / 6 = 30
    const fading = [e(W2, 60n, 1), e(W2, 0n, 15), e(W2, 0n, 16)]; //     plain mean 20; weighted 240 / 6 = 40
    const entries = [...improving, ...fading, e(W3, 0n, 1), e(W3, 0n, 2)]; // W3 has too few to be ranked
    expect(rankLeaders(entries).map((r) => r.forecaster)).toEqual([W2, W1]);
    expect(rankLeadersRecent(entries, D0).map((r) => r.forecaster)).toEqual([W1, W2]);
    // Day 6 still counts in full and day 7 counts half.
    const edge = (age: number) => rankLeadersRecent([e(W1, 12n, age), e(W1, 0n, 7), e(W1, 0n, 7), e(W2, 5n, 0), e(W2, 5n, 0), e(W2, 5n, 0)], D0).map((r) => r.forecaster);
    expect(edge(6)).toEqual([W2, W1]); // 24 / 4 = 6 > 5
    expect(edge(7)).toEqual([W1, W2]); // 12 / 3 = 4 < 5
    // Exact above 2^53, and equal results keep the usual tie order.
    const x = 2n ** 55n;
    expect(rankLeadersRecent([e(W1, x, 0), e(W1, x, 0), e(W1, x + 1n, 0), e(W2, x, 0), e(W2, x, 0), e(W2, x, 0)], D0).map((r) => r.forecaster)).toEqual([W2, W1]);
    expect(rankLeadersRecent([e(W2, 5n, 0), e(W2, 5n, 0), e(W2, 5n, 0), e(W1, 5n, 0), e(W1, 5n, 0), e(W1, 5n, 0)], D0).map((r) => r.forecaster)).toEqual([W1, W2]);
  });
});

// ---------------------------------------------------------------------------------------------------
// In-memory store (same contract as sqlBucketStore; the PostgreSQL block below runs that one).
// ---------------------------------------------------------------------------------------------------
function memoryStore(stations: OpenStation[] = [ST]) {
  const questions = new Map<string, Question>();
  const forecasts = new Map<string, { forecaster: string; walletScheme: string; probs: bigint[]; submittedAt: number; score?: any }>();
  const days = new Map<string, StationDay>();
  const k = (s: string, d: string) => `${s}|${d}`;
  const store: BucketStore & { questions: typeof questions; forecasts: typeof forecasts; days: typeof days } = {
    questions, forecasts, days,
    async stations(entries) { return stations.filter((s) => entries.includes(s.stationId) || entries.includes(s.stationAlias)); },
    async question(s, d) { return questions.get(k(s, d)) ?? null; },
    async questionsOn(ids, ds) { return [...questions.values()].filter((q) => ids.includes(q.stationId) && ds.includes(q.day)); },
    async unsettled(s, endedBy, limit) { return [...questions.values()].filter((q) => q.stationId === s && q.status === 'open' && q.dayStart <= endedBy).sort((a, b) => a.dayStart - b.dayStart).slice(0, limit); },
    async insertQuestion(q) { if (questions.has(k(q.stationId, q.day))) return false; questions.set(k(q.stationId, q.day), { ...q, status: 'open', highFp: null, outcome: null }); return true; },
    async upsertForecast(f, nowSec) {
      const q = questions.get(k(f.stationId, f.day));
      if (!q || q.status !== 'open' || nowSec >= q.closesAt || f.probs.length !== q.count) return false;
      forecasts.set(`${k(f.stationId, f.day)}|${f.forecaster}`, { forecaster: f.forecaster, walletScheme: f.walletScheme, probs: f.probs, submittedAt: nowSec });
      return true;
    },
    async entries(s, d) { return [...forecasts.keys()].filter((x) => x.startsWith(`${k(s, d)}|`)).length; },
    async forecastsFor(s, d) { return [...forecasts.entries()].filter(([x]) => x.startsWith(`${k(s, d)}|`)).map(([, f]) => ({ forecaster: f.forecaster, probs: f.probs })); },
    async settle(s, d, result) {
      const q = questions.get(k(s, d));
      if (!q || q.status !== 'open') return false;
      if (result.status === 'void') { q.status = 'void'; return true; }
      for (const sc of result.scores) { const f = forecasts.get(`${k(s, d)}|${sc.forecaster}`); if (f) f.score = sc; }
      Object.assign(q, { status: 'settled', highFp: result.highFp, outcome: result.outcome });
      return true;
    },
    async stationDay(s, start) { return days.get(`${s}|${start}`) ?? null; },
    async saveStationDay(d) {
      const key = `${d.stationId}|${d.dayStart}`;
      if (!days.has(key)) days.set(key, d);
      return days.get(key) as StationDay;
    },
    async latestHigh(s, since, before) {
      const hit = [...days.values()].filter((d) => d.stationId === s && d.status === 'settled' && d.dayStart >= since && d.dayStart < before).sort((a, b) => b.dayStart - a.dayStart)[0];
      return hit ? hit.highFp : null;
    },
    async mine(forecaster) {
      const out: StoredForecast[] = [];
      for (const [key, f] of forecasts) {
        if (f.forecaster !== forecaster) continue;
        const [s, d] = key.split('|');
        const q = questions.get(k(s, d)) as Question;
        out.push({ stationId: s, stationAlias: q.stationAlias, day: d, forecaster, walletScheme: f.walletScheme, probs: f.probs, submittedAt: f.submittedAt,
          points: f.score?.points ?? null, loss: f.score?.loss ?? null, rps: f.score?.rps ?? null, brier: f.score?.brier ?? null,
          question: { status: q.status, highFp: q.highFp, outcome: q.outcome, closesAt: q.closesAt, loFp: q.loFp, widthFp: q.widthFp, count: q.count } });
      }
      return out;
    },
    async scoredSince(from, to) {
      const out = [];
      for (const [key, f] of forecasts) {
        const d = key.split('|')[1];
        if (f.score && d >= from && d <= to) out.push({ forecaster: f.forecaster, loss: f.score.loss, points: f.score.points, day: d });
      }
      return out;
    },
  };
  return store;
}

function addQuestion(store: BucketStore, day: number, lo = 900n) {
  const t = questionTimes(LON, day);
  return store.insertQuestion({ stationId: STATION, stationAlias: ALIAS, day: dayIso(day), lonTenths: LON, dayStart: t.dayStart, closesAt: t.closesAt,
    loFp: lo, widthFp: 100n, count: BUCKET_COUNT }, 0);
}

// ---------------------------------------------------------------------------------------------------
describe('routes', () => {
  let store: ReturnType<typeof memoryStore>;
  let clock: number;
  const app = () => {
    const a = express();
    a.use('/api/bucket-forecasts', createBucketForecastRouter({
      store, now: () => clock * 1000, rateLimit: (_q, _s, n) => n(), profileKey: (addr) => `c_${addr.slice(2, 26)}`,
      authenticate: (req: any, res, next) => {
        const raw = req.headers['x-test-user'];
        if (!raw) return void res.status(401).json({ error: 'no token' });
        req.user = JSON.parse(String(raw));
        next();
      },
    }));
    return a;
  };
  const as = (address: string, walletScheme?: string) => JSON.stringify({ address, ...(walletScheme ? { walletScheme } : {}) });
  const send = (user: string, body: unknown) => request(app()).post('/api/bucket-forecasts/forecast').set('x-test-user', user).send(body);
  const even = () => Array.from({ length: BUCKET_COUNT }, () => 10_000 / BUCKET_COUNT);
  const tomorrow = dayIso(D0 + 1);

  beforeEach(async () => {
    process.env.BUCKET_FORECASTS_ENABLED = 'true';
    process.env.BUCKET_FORECAST_STATIONS = ALIAS;
    delete process.env.BUCKET_FORECAST_WALLET_SCHEMES;
    store = memoryStore();
    clock = START + 2 * 3600; // local today = D0
    await addQuestion(store, D0);
    await addQuestion(store, D0 + 1);
  });
  afterAll(() => { delete process.env.BUCKET_FORECASTS_ENABLED; delete process.env.BUCKET_FORECAST_STATIONS; });

  it('every path is 404 while the switch is off', async () => {
    process.env.BUCKET_FORECASTS_ENABLED = 'false';
    for (const path of ['/status', '/questions', '/mine', '/leaderboard']) expect((await request(app()).get(`/api/bucket-forecasts${path}`)).status).toBe(404);
    expect((await send(as(W1, 'ed25519'), {})).status).toBe(404);
  });

  it('status names the settings', async () => {
    const res = await request(app()).get('/api/bucket-forecasts/status');
    expect(res.body).toMatchObject({ enabled: true, bucketWidthC: 1, bucketCount: 8, displayUnit: 'F', walletSchemes: ['ed25519', 'passkey'], closes: 'local_day_start', stations: [ALIAS] });
    expect(res.body.note).toBe('Points only. Nothing is paid or staked.');
  });

  it('questions: today is closed, tomorrow open; counts only, never anyone\'s chances', async () => {
    expect((await send(as(W2, 'passkey'), { stationAlias: ALIAS, day: tomorrow, probs: even() })).status).toBe(200);
    const res = await request(app()).get('/api/bucket-forecasts/questions');
    expect(res.status).toBe(200);
    const byTab = Object.fromEntries(res.body.questions.map((q: any) => [q.tab, q]));
    expect(byTab.today).toMatchObject({ stationAlias: ALIAS, day: dayIso(D0), entries: 0, result: null });
    expect(byTab.tomorrow).toMatchObject({ day: tomorrow, entries: 1, closesAt: new Date(questionTimes(LON, D0 + 1).closesAt * 1000).toISOString() });
    expect(byTab.tomorrow.buckets[4]).toEqual({ index: 4, labelF: '53.6 to 55.4 °F', labelC: '12 to 13 °C' });
    expect(JSON.stringify(res.body)).not.toMatch(/1250|probs|0x/);
  });

  it('wallet kinds: 12-word and passkey play; others and old tokens do not', async () => {
    const body = { stationAlias: ALIAS, day: tomorrow, probs: even() };
    expect((await send(as(W1, 'ed25519'), body)).status).toBe(200);
    expect((await send(as(W2, 'passkey'), body)).status).toBe(200);
    expect((await send(as(W3, 'evm'), body)).body.error.code).toBe('WALLET_SCHEME_NOT_ALLOWED');
    expect((await send(as(W3), body)).body.error.code).toBe('WALLET_SCHEME_UNKNOWN');
    process.env.BUCKET_FORECAST_WALLET_SCHEMES = 'ed25519';
    expect((await send(as(W2, 'passkey'), body)).status).toBe(403);
    expect((await request(app()).post('/api/bucket-forecasts/forecast').send(body)).status).toBe(401);
  });

  it('a forecast can be changed until the question closes, then it is refused', async () => {
    const user = as(W1, 'ed25519');
    const first = await send(user, { stationAlias: ALIAS, day: tomorrow, probs: even() });
    expect(first.body).toMatchObject({ stationAlias: ALIAS, day: tomorrow, probs: even() });
    const sharp = [0, 0, 0, 2000, 6000, 2000, 0, 0];
    expect((await send(user, { stationAlias: ALIAS, day: tomorrow, probs: sharp })).status).toBe(200);
    expect([...store.forecasts.values()].map((f) => f.probs.map(Number))).toEqual([sharp]);
    clock = questionTimes(LON, D0 + 1).closesAt;
    const late = await send(user, { stationAlias: ALIAS, day: tomorrow, probs: even() });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('QUESTION_CLOSED');
    expect((await send(user, { stationAlias: ALIAS, day: dayIso(D0), probs: even() })).body.error.code).toBe('QUESTION_CLOSED');
  });

  it('the route itself refuses a closed question, before the store is asked', async () => {
    let writes = 0;
    const upsert = store.upsertForecast.bind(store);
    store.upsertForecast = async (f, nowSec) => { writes += 1; return upsert(f, nowSec); };
    clock = questionTimes(LON, D0 + 1).closesAt + 1;
    const res = await send(as(W1, 'ed25519'), { stationAlias: ALIAS, day: tomorrow, probs: even() });
    expect(res.body.error).toMatchObject({ code: 'QUESTION_CLOSED', closesAt: new Date(questionTimes(LON, D0 + 1).closesAt * 1000).toISOString() });
    expect(writes).toBe(0);
  });

  it('refuses a wrong bucket count, a sum other than 100 %, an unknown day or station', async () => {
    const user = as(W1, 'ed25519');
    expect((await send(user, { stationAlias: ALIAS, day: tomorrow, probs: [5000, 5000] })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await send(user, { stationAlias: ALIAS, day: tomorrow, probs: [...even().slice(1), 1] })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await send(user, { stationAlias: ALIAS, day: dayIso(D0 + 5), probs: even() })).body.error.code).toBe('QUESTION_NOT_FOUND');
    expect((await send(user, { stationAlias: 'st_ffffffffffff', day: tomorrow, probs: even() })).body.error.code).toBe('STATION_NOT_OPEN');
  });

  it('mine shows the result after settling; the leaderboard ranks on exact loss with profile keys only', async () => {
    const day = dayIso(D0 + 1);
    const forecastsBy: Record<string, number[]> = { [W1]: [0, 0, 0, 0, 10000, 0, 0, 0], [W2]: [0, 0, 0, 2500, 5000, 2500, 0, 0], [W3]: even() };
    for (const [w, probs] of Object.entries(forecastsBy)) expect((await send(as(w, 'ed25519'), { stationAlias: ALIAS, day, probs })).status).toBe(200);
    // Settle three days the same way so everyone reaches the minimum count.
    for (const extra of [D0 + 2, D0 + 3]) {
      await addQuestion(store, extra);
      for (const [w, probs] of Object.entries(forecastsBy)) await store.upsertForecast({ stationId: STATION, day: dayIso(extra), forecaster: w, walletScheme: 'ed25519', probs: probs.map(BigInt) }, 0);
    }
    const q = { lo: 900n, width: 100n, count: BUCKET_COUNT };
    for (const d of [D0 + 1, D0 + 2, D0 + 3]) {
      const scores = (await store.forecastsFor(STATION, dayIso(d))).map((f) => {
        const s = scoreBuckets(q, f.probs, 1250n);
        return { forecaster: f.forecaster, rps: s.rps, loss: s.loss, brier: s.brier, points: Number(s.points) };
      });
      await store.settle(STATION, dayIso(d), { status: 'settled', highFp: 1250n, outcome: 4, scores }, 0);
    }
    clock = questionTimes(LON, D0 + 3).settleAfter;
    const mine = await request(app()).get('/api/bucket-forecasts/mine').set('x-test-user', as(W2, 'ed25519'));
    const row = mine.body.forecasts.find((f: any) => f.day === day);
    expect(row).toMatchObject({ status: 'settled', probs: forecastsBy[W2], result: { highC: '12.5', highF: '54.5', bucket: 4, chanceOnOutcome: 5000 } });
    expect(row.result.points).toBe(Number(scoreBuckets(q, bp(...forecastsBy[W2]), 1250n).points));

    const lb = await request(app()).get('/api/bucket-forecasts/leaderboard?window=7');
    expect(lb.body.leaders.map((l: any) => l.profileKey)).toEqual([W1, W2, W3].map((w) => `c_${w.slice(2, 26)}`));
    expect(lb.body.leaders[0]).toMatchObject({ rank: 1, forecasts: 3, meanPoints: 1_000_000 });
    expect(JSON.stringify(lb.body)).not.toMatch(/0x/);
    expect(lb.body).not.toHaveProperty('order');
    const recent = await request(app()).get('/api/bucket-forecasts/leaderboard?window=30&order=recent');
    expect(recent.body).toMatchObject({ window: 30, order: 'recent', recentHalfDays: 7 });
    expect(recent.body.leaders).toHaveLength(3);
    expect(JSON.stringify(recent.body)).not.toMatch(/0x/);
    expect((await request(app()).get('/api/bucket-forecasts/leaderboard?window=7&order=best')).status).toBe(400);
    expect((await request(app()).get('/api/bucket-forecasts/leaderboard?window=9')).status).toBe(400);
    expect((await request(app()).get('/api/bucket-forecasts/questions')).body.questions.find((x: any) => x.day === dayIso(D0 + 3))?.result ?? null).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------
// Settle job over a fake chain: one block a minute from T0.
// ---------------------------------------------------------------------------------------------------
const T0 = (D0 - 3) * DAY_S;
const heightAt = (t: number) => Math.floor((t - T0) / 60) + 1; // first block at or after t (blocks at T0 + (h−1)·60)
interface FakeReading { observedAt: number; temperature: number; quorum?: boolean; provenance?: string | null; landedAt?: number }
function fakeChain(tipTime: number, readings: FakeReading[], opts: { busyAfter?: number } = {}) {
  const tip = heightAt(tipTime) - 1;
  const items = readings.map((r, i) => ({
    commit_id: `c${i}`, height: heightAt((r.landedAt ?? r.observedAt) + 30), observed_at: r.observedAt,
    values: { temperature_c: r.temperature }, provenance_class: r.provenance ?? null, attestation: { has_quorum: r.quorum !== false },
  }));
  const calls = { n: 0 };
  const get = async (path: string, q?: Record<string, unknown>) => {
    calls.n += 1;
    if (opts.busyAfter !== undefined && calls.n > opts.busyAfter) return { ok: false, status: 429, payload: null };
    if (path === '/blockchain') return { ok: true, status: 200, payload: { height: tip } };
    const block = /^\/chain\/block\/(\d+)$/.exec(path);
    if (block) {
      const h = Number(block[1]);
      return { ok: true, status: 200, payload: { height: h, timestamp: new Date((T0 + (h - 1) * 60) * 1000).toISOString() } };
    }
    if (path.endsWith('/observations')) {
      const after = Number(q?.after);
      const upto = Math.min(after + 64, tip);
      return { ok: true, status: 200, payload: { items: items.filter((it) => it.height > after && it.height <= upto), next_after: upto, next_offset: 0, has_more: upto < tip } };
    }
    return { ok: false, status: 404, payload: null };
  };
  return { get, calls };
}
const hourly = (day: number, hours: number, at = (h: number) => 10 + h * 0.1): FakeReading[] =>
  Array.from({ length: hours }, (_, h) => ({ observedAt: localDayStart(LON, day) + h * 3600 + 600, temperature: Number(at(h).toFixed(2)) }));

describe('settle job', () => {
  const pass = (store: BucketStore, nowSec: number, chain: ReturnType<typeof fakeChain>, extra = {}) =>
    runBucketPass({ store, get: chain.get, nowSec, stations: [ST], readsPerMin: 60, now: () => 0, sleep: async () => {}, ...extra });

  it('reads yesterday\'s high and opens tomorrow\'s question around it', async () => {
    const store = memoryStore();
    const now = START + 2 * 3600;
    const chain = fakeChain(now, hourly(D0 - 1, 24));
    const c = await pass(store, now, chain);
    expect(c).toMatchObject({ created: 1, daysRead: 1, failed: 0, nodeBusy: false });
    expect(await store.stationDay(STATION, localDayStart(LON, D0 - 1))).toEqual({ stationId: STATION, dayStart: localDayStart(LON, D0 - 1), day: dayIso(D0 - 1), status: 'settled', highFp: 1230n, coveredHours: 24 });
    expect(await store.question(STATION, dayIso(D0 + 1))).toMatchObject({ loFp: 900n, widthFp: 100n, count: 8, status: 'open', closesAt: questionTimes(LON, D0 + 1).closesAt });
    // Next pass: nothing more to read or make.
    expect(await pass(store, now + 600, chain)).toMatchObject({ created: 0, daysRead: 0, nodeReads: 0 });
  });

  it('settles a finished day: scores every forecast with the rule; uncounted and out-of-day readings are ignored', async () => {
    const store = memoryStore();
    await addQuestion(store, D0 - 1);
    const probs = { [W1]: bp(0, 0, 0, 0, 10000, 0, 0, 0), [W2]: bp(1250, 1250, 1250, 1250, 1250, 1250, 1250, 1250) };
    for (const [w, p] of Object.entries(probs)) store.forecasts.set(`${STATION}|${dayIso(D0 - 1)}|${w}`, { forecaster: w, walletScheme: 'ed25519', probs: p, submittedAt: 0 });
    const readings = [
      ...hourly(D0 - 1, 24),
      { observedAt: START - 1800, temperature: 30, quorum: false }, // no quorum
      { observedAt: START - 1700, temperature: 31, provenance: 'synthetic' },
      { observedAt: START + 60, temperature: 32 }, // next day
      { observedAt: START - DAY_S - 60, temperature: 33 }, // day before
    ];
    const now = START + 2 * 3600;
    const c = await pass(store, now, fakeChain(now, readings));
    expect(c).toMatchObject({ settled: 1, voided: 0 });
    const q = (await store.question(STATION, dayIso(D0 - 1))) as Question;
    expect(q).toMatchObject({ status: 'settled', highFp: 1230n, outcome: 4 });
    const rule = { lo: 900n, width: 100n, count: 8 };
    for (const [w, p] of Object.entries(probs)) {
      const s = scoreBuckets(rule, p, 1230n);
      expect(store.forecasts.get(`${STATION}|${dayIso(D0 - 1)}|${w}`)?.score).toEqual({ forecaster: w, rps: s.rps, loss: s.loss, brier: s.brier, points: Number(s.points) });
    }
  });

  it('a late-landing reading inside the delay counts; one after it does not', async () => {
    const store = memoryStore();
    const now = START + 2 * 3600;
    const late = { observedAt: START - 120, temperature: 20, landedAt: START + SETTLE_DELAY_S - 300 };
    const tooLate = { observedAt: START - 60, temperature: 25, landedAt: START + SETTLE_DELAY_S + 60 };
    await pass(store, now, fakeChain(now, [...hourly(D0 - 1, 24), late, tooLate]));
    expect((await store.stationDay(STATION, localDayStart(LON, D0 - 1)))?.highFp).toBe(2000n);
  });

  it('a day with too few hours is void: the question gets no points, and tomorrow is centred on an older high', async () => {
    const store = memoryStore();
    await addQuestion(store, D0 - 1);
    await store.saveStationDay({ stationId: STATION, dayStart: localDayStart(LON, D0 - 3), day: dayIso(D0 - 3), status: 'settled', highFp: -250n, coveredHours: 24 }, 0);
    const now = START + 2 * 3600;
    const c = await pass(store, now, fakeChain(now, hourly(D0 - 1, 17)));
    expect(c).toMatchObject({ voided: 1, created: 1 });
    expect((await store.question(STATION, dayIso(D0 - 1)))?.status).toBe('void');
    expect((await store.stationDay(STATION, localDayStart(LON, D0 - 1)))).toMatchObject({ status: 'void', highFp: null, coveredHours: 17 });
    expect((await store.question(STATION, dayIso(D0 + 1)))?.loFp).toBe(-600n);
  });

  it('waits for the delay after the day ends; reads nothing before', async () => {
    const store = memoryStore();
    await addQuestion(store, D0 - 1);
    const now = START + SETTLE_DELAY_S - 1;
    const chain = fakeChain(now, hourly(D0 - 1, 24));
    expect(await pass(store, now, chain)).toMatchObject({ settled: 0, created: 0, daysRead: 0, nodeReads: 0 });
  });

  it('settles on the day result that was persisted, even when another worker saved a different one first', async () => {
    const store = memoryStore();
    await addQuestion(store, D0 - 1);
    store.forecasts.set(`${STATION}|${dayIso(D0 - 1)}|${W1}`, { forecaster: W1, walletScheme: 'ed25519', probs: bp(0, 0, 0, 0, 10000, 0, 0, 0), submittedAt: 0 });
    const start = localDayStart(LON, D0 - 1);
    const save = store.saveStationDay.bind(store);
    // The other worker's result lands between our cache check and our insert.
    store.saveStationDay = async (d, n) => {
      await save({ ...d, status: 'settled', highFp: 1500n, coveredHours: 20 }, n);
      return save(d, n);
    };
    const now = START + 2 * 3600;
    await pass(store, now, fakeChain(now, hourly(D0 - 1, 24)));
    const q = await store.question(STATION, dayIso(D0 - 1));
    expect(q).toMatchObject({ status: 'settled', highFp: 1500n, outcome: 7 });
    expect(store.forecasts.get(`${STATION}|${dayIso(D0 - 1)}|${W1}`)?.score.loss).toBe(scoreBuckets({ lo: 900n, width: 100n, count: 8 }, bp(0, 0, 0, 0, 10000, 0, 0, 0), 1500n).loss);
    expect((await store.stationDay(STATION, start))?.highFp).toBe(1500n);
  });

  it('settles over the window the question advertised, even if the station has since moved across an offset boundary', async () => {
    const moved = { ...ST, lonTenths: -990 }; // −99.0°: now UTC−7, the question was made at UTC−6
    expect(localDayStart(moved.lonTenths, D0 - 1)).toBe(localDayStart(LON, D0 - 1) + 3600);
    const store = memoryStore([moved]);
    await addQuestion(store, D0 - 1);
    const hot = { observedAt: START + 1800, temperature: 30 }; // inside the UTC−7 day D0−1, after the advertised one
    const now = START + 3 * 3600;
    await pass(store, now, fakeChain(now, [...hourly(D0 - 1, 24), hot]), { maxDaysRead: 1, stations: [moved] });
    expect(await store.question(STATION, dayIso(D0 - 1))).toMatchObject({ status: 'settled', highFp: 1230n, outcome: 4 });
    expect((await store.stationDay(STATION, localDayStart(LON, D0 - 1)))?.highFp).toBe(1230n);
  });

  it('a 429 ends the pass and keeps nothing half-done', async () => {
    const store = memoryStore([ST, { ...ST, stationId: 'PWS-TEST-0002', stationAlias: 'st_0123456789ac' }]);
    const now = START + 2 * 3600;
    const c = await pass(store, now, fakeChain(now, hourly(D0 - 1, 24), { busyAfter: 3 }));
    expect(c).toMatchObject({ nodeBusy: true, created: 0, daysRead: 0 });
    expect(store.days.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------
// The PostgreSQL store on a real database: migration twice, close rule, settle atomically.
// ---------------------------------------------------------------------------------------------------
const PG_URL = process.env.BACKFILL_TEST_PG_URL;
(PG_URL ? describe : describe.skip)('sqlBucketStore on real PostgreSQL', () => {
  const postgres = require('postgres');
  const { readFileSync } = require('node:fs');
  const schema = `bucket_0048_${process.pid}`;
  let sql: any;
  let store: BucketStore;

  beforeAll(async () => {
    sql = postgres(PG_URL as string, { max: 1, onnotice: () => {} });
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe('CREATE TABLE weather_stations (station_id text NOT NULL UNIQUE, latitude double precision, longitude double precision)');
    await sql.unsafe(`INSERT INTO weather_stations VALUES ('${STATION}', 46.8, -92.96), ('PWS-NO-LON', 46.8, NULL)`);
    const migration = readFileSync('drizzle/migrations/0049_bucket_forecasts.sql', 'utf8');
    for (let i = 0; i < 2; i += 1) for (const statement of migration.split('--> statement-breakpoint')) await sql.unsafe(statement);
    store = sqlBucketStore(async (text, params = []) => ({ rows: await sql.unsafe(text, params as any[]) }));
  });
  afterAll(async () => {
    if (!sql) return;
    await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
    await sql.end({ timeout: 5 });
  });

  it('stations by id or alias, with the 0.1° longitude; no longitude = skipped', async () => {
    const byId = await store.stations([STATION, 'PWS-NO-LON']);
    expect(byId).toHaveLength(1);
    expect(byId[0]).toMatchObject({ stationId: STATION, lonTenths: -930 });
    expect(byId[0].stationAlias).toMatch(/^st_[0-9a-f]{12}$/);
    expect(await store.stations([byId[0].stationAlias])).toEqual(byId);
  });

  it('question, forecasts until close, settle in one statement, mine, leaderboard rows, station days', async () => {
    const real = (await store.stations([STATION]))[0];
    const t = questionTimes(LON, D0);
    const day = dayIso(D0);
    const q = { stationId: STATION, stationAlias: real.stationAlias, day, lonTenths: LON, dayStart: t.dayStart, closesAt: t.closesAt, loFp: -300n, widthFp: 100n, count: 8 };
    expect(await store.insertQuestion(q, t.closesAt - DAY_S)).toBe(true);
    expect(await store.insertQuestion(q, t.closesAt - DAY_S)).toBe(false);
    expect(await store.question(STATION, day)).toEqual({ ...q, status: 'open', highFp: null, outcome: null });

    const even = Array.from({ length: 8 }, () => 1250n);
    const sharp = bp(0, 0, 0, 0, 10000, 0, 0, 0);
    expect(await store.upsertForecast({ stationId: STATION, day, forecaster: W1, walletScheme: 'ed25519', probs: even }, t.closesAt - 10)).toBe(true);
    expect(await store.upsertForecast({ stationId: STATION, day, forecaster: W1, walletScheme: 'passkey', probs: sharp }, t.closesAt - 5)).toBe(true);
    expect(await store.upsertForecast({ stationId: STATION, day, forecaster: W2, walletScheme: 'ed25519', probs: even }, t.closesAt - 1)).toBe(true);
    // Closed, wrong length, or no such question: nothing is written.
    expect(await store.upsertForecast({ stationId: STATION, day, forecaster: W3, walletScheme: 'ed25519', probs: even }, t.closesAt)).toBe(false);
    expect(await store.upsertForecast({ stationId: STATION, day, forecaster: W1, walletScheme: 'ed25519', probs: even }, t.closesAt)).toBe(false);
    expect(await store.upsertForecast({ stationId: STATION, day, forecaster: W3, walletScheme: 'ed25519', probs: bp(5000, 5000) }, 0)).toBe(false);
    expect(await store.upsertForecast({ stationId: STATION, day: dayIso(D0 + 9), forecaster: W3, walletScheme: 'ed25519', probs: even }, 0)).toBe(false);
    expect(await store.entries(STATION, day)).toBe(2);
    expect(await store.forecastsFor(STATION, day)).toEqual([{ forecaster: W1, probs: sharp }, { forecaster: W2, probs: even }]);
    expect((await store.unsettled(STATION, t.dayStart, 5)).map((x) => x.day)).toEqual([day]);
    expect(await store.unsettled(STATION, t.dayStart - 1, 5)).toEqual([]);

    const rule = { lo: -300n, width: 100n, count: 8 };
    const scores = (await store.forecastsFor(STATION, day)).map((f) => {
      const s = scoreBuckets(rule, f.probs, 50n);
      return { forecaster: f.forecaster, rps: s.rps, loss: s.loss, brier: s.brier, points: Number(s.points) };
    });
    expect(await store.settle(STATION, day, { status: 'settled', highFp: 50n, outcome: 4, scores }, t.settleAfter)).toBe(true);
    expect(await store.question(STATION, day)).toMatchObject({ status: 'settled', highFp: 50n, outcome: 4 });
    // A second settle changes nothing: not the status, and not one score (different scores are offered).
    expect(await store.settle(STATION, day, { status: 'void' }, t.settleAfter + 1)).toBe(false);
    const other = scores.map((x) => ({ ...x, rps: 1n, loss: 1n, brier: 1n, points: 7 }));
    expect(await store.settle(STATION, day, { status: 'settled', highFp: 999n, outcome: 7, scores: other }, t.settleAfter + 2)).toBe(false);
    expect((await store.question(STATION, day))).toMatchObject({ status: 'settled', highFp: 50n, outcome: 4 });

    const mine = await store.mine(W1, 10);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ stationAlias: real.stationAlias, day, walletScheme: 'passkey', probs: sharp, points: 1_000_000, loss: 0n,
      question: { status: 'settled', highFp: 50n, outcome: 4, closesAt: t.closesAt, loFp: -300n, widthFp: 100n, count: 8 } });
    expect(mine[0].submittedAt).toBe(t.closesAt - 5);
    const rows = await store.scoredSince(dayIso(D0 - 1), dayIso(D0));
    expect(rows.sort((a, b) => (a.forecaster < b.forecaster ? -1 : 1))).toEqual(scores.map((s) => ({ forecaster: s.forecaster, loss: s.loss, points: s.points, day })));

    const s2 = localDayStart(LON, D0 - 2);
    const s1 = localDayStart(LON, D0 - 1);
    await store.saveStationDay({ stationId: STATION, dayStart: s2, day: dayIso(D0 - 2), status: 'settled', highFp: -250n, coveredHours: 20 }, 0);
    const first = { stationId: STATION, dayStart: s1, day: dayIso(D0 - 1), status: 'void' as const, highFp: null, coveredHours: 3 };
    expect(await store.saveStationDay(first, 0)).toEqual(first);
    // First write wins, and the caller gets the persisted row back, not its own.
    expect(await store.saveStationDay({ ...first, status: 'settled', highFp: 9n, coveredHours: 24 }, 0)).toEqual(first);
    expect(await store.stationDay(STATION, s1)).toEqual(first);
    // Another window for the same local day (a station that moved) is its own record.
    expect(await store.stationDay(STATION, s1 + 3600)).toBeNull();
    expect(await store.latestHigh(STATION, s1 - 7 * DAY_S, s1 + DAY_S)).toBe(-250n);
    expect(await store.latestHigh(STATION, s1, s1 + DAY_S)).toBeNull();
  });

  it('a concurrent settle and void: exactly one wins, and the scores agree with the winner', async () => {
    const sql2 = postgres(PG_URL as string, { max: 1, onnotice: () => {} });
    try {
      await sql2.unsafe(`SET search_path TO ${schema}`);
      const store2 = sqlBucketStore(async (text, params = []) => ({ rows: await sql2.unsafe(text, params as any[]) }));
      for (let round = 0; round < 6; round += 1) {
        const d = D0 + 10 + round;
        const t = questionTimes(LON, d);
        const day = dayIso(d);
        await store.insertQuestion({ stationId: STATION, stationAlias: ALIAS, day, lonTenths: LON, dayStart: t.dayStart, closesAt: t.closesAt, loFp: 0n, widthFp: 100n, count: 8 }, 0);
        await store.upsertForecast({ stationId: STATION, day, forecaster: W1, walletScheme: 'ed25519', probs: bp(0, 0, 0, 0, 10000, 0, 0, 0) }, 0);
        const score = { forecaster: W1, rps: 0n, loss: 0n, brier: 0n, points: 1_000_000 };
        const [a, b] = round % 2 === 0
          ? await Promise.all([store.settle(STATION, day, { status: 'settled', highFp: 350n, outcome: 4, scores: [score] }, t.settleAfter), store2.settle(STATION, day, { status: 'void' }, t.settleAfter)])
          : await Promise.all([store2.settle(STATION, day, { status: 'void' }, t.settleAfter), store.settle(STATION, day, { status: 'settled', highFp: 350n, outcome: 4, scores: [score] }, t.settleAfter)]);
        expect([a, b].filter(Boolean)).toHaveLength(1);
        const q = await store.question(STATION, day);
        const mine = (await store.mine(W1, 100)).find((f) => f.day === day);
        if (q?.status === 'settled') expect(mine?.points).toBe(1_000_000);
        else { expect(q?.status).toBe('void'); expect(mine?.points).toBeNull(); }
      }
    } finally {
      await sql2.end({ timeout: 5 });
    }
  });

  it('a void question keeps forecasts unscored', async () => {
    const t = questionTimes(LON, D0 + 1);
    const day = dayIso(D0 + 1);
    await store.insertQuestion({ stationId: STATION, stationAlias: ALIAS, day, lonTenths: LON, dayStart: t.dayStart, closesAt: t.closesAt, loFp: 0n, widthFp: 100n, count: 8 }, 0);
    await store.upsertForecast({ stationId: STATION, day, forecaster: W3, walletScheme: 'ed25519', probs: Array.from({ length: 8 }, () => 1250n) }, 0);
    await store.settle(STATION, day, { status: 'void' }, t.settleAfter);
    expect((await store.question(STATION, day))?.status).toBe('void');
    expect((await store.mine(W3, 5))[0]).toMatchObject({ points: null, loss: null });
  });
});

// ---------------------------------------------------------------------------------------------------
// The repo's migration runner (drizzle migrate, scripts/run-migrations.ts) from a database at 0047: it applies
// the registrar's 0048 and then 0049, in journal order, and nothing twice.
// ---------------------------------------------------------------------------------------------------
(PG_URL ? describe : describe.skip)('migration runner from 0047', () => {
  it('applies 0048_website_station_device_claims then 0049_bucket_forecasts', async () => {
    const { Client } = require('pg');
    const { drizzle } = require('drizzle-orm/node-postgres');
    const { migrate } = require('drizzle-orm/node-postgres/migrator');
    const { readFileSync } = require('node:fs');
    const schema = `bucket_runner_${process.pid}`;
    const client = new Client({ connectionString: PG_URL });
    await client.connect();
    try {
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET search_path TO ${schema}`);
      const journal = JSON.parse(readFileSync('drizzle/migrations/meta/_journal.json', 'utf8'));
      const tags = journal.entries.map((e: any) => e.tag);
      // Later migrations (0050+) may follow; the runner must still apply 0048 and 0049 in order after 0047.
      const i47 = tags.indexOf('0047_bond_payout_history');
      expect(tags.slice(i47, i47 + 3)).toEqual(['0047_bond_payout_history', '0048_website_station_device_claims', '0049_bucket_forecasts']);
      // The runner applies entries whose `when` is newer than the last applied: 0047 < 0048 < 0049, and both newer
      // than every earlier entry. (Older entries are not all in time order on main; that predates this change.)
      const whens = journal.entries.map((e: any) => e.when);
      const [w47, w48, w49] = whens.slice(i47, i47 + 3);
      expect(w47 < w48 && w48 < w49).toBe(true);
      expect(Math.max(...whens.slice(0, i47))).toBeLessThan(w48);
      for (let i = i47 + 1; i < whens.length; i += 1) expect(whens[i]).toBeGreaterThan(whens[i - 1]);
      expect(new Set(journal.entries.map((e: any) => e.idx)).size).toBe(journal.entries.length);
      // A database at 0047: the runner's table with 0047 as the newest applied migration.
      await client.query(`CREATE TABLE ${schema}.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`);
      const at47 = journal.entries.find((e: any) => e.tag === '0047_bond_payout_history');
      await client.query(`INSERT INTO ${schema}.__drizzle_migrations (hash, created_at) VALUES ('seed-0047', $1)`, [at47.when]);
      await migrate(drizzle(client), { migrationsFolder: 'drizzle/migrations', migrationsSchema: schema });
      const applied = (await client.query(`SELECT created_at::text AS created_at FROM ${schema}.__drizzle_migrations ORDER BY id`)).rows.map((r: any) => Number(r.created_at));
      expect(applied).toEqual([at47.when, ...journal.entries.slice(i47 + 1).map((e: any) => e.when)]);
      const tables = (await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name`, [schema])).rows.map((r: any) => r.table_name);
      expect(tables).toEqual(expect.arrayContaining(['website_station_device_claims', 'bucket_questions', 'bucket_forecasts', 'bucket_station_days']));
      // Run again: nothing more is applied.
      await migrate(drizzle(client), { migrationsFolder: 'drizzle/migrations', migrationsSchema: schema });
      expect(Number((await client.query(`SELECT count(*) AS n FROM ${schema}.__drizzle_migrations`)).rows[0].n)).toBe(journal.entries.length - i47);
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await client.end();
    }
  });
});
