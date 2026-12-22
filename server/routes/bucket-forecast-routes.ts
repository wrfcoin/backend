/**
 * Bucket forecasts (epic 14, Tony approved 2026-12-10): "highest temperature at this station on day D?",
 * answered as a chance per 1 °C bucket. Points only: nothing is paid, staked or sent to the chain.
 *
 *   GET  /api/bucket-forecasts/status       { enabled, bucket width, count, display unit, wallet kinds, stations } (public)
 *   GET  /api/bucket-forecasts/questions    today's and tomorrow's question per open station, in each station's own
 *                                           local day: buckets with °F and °C labels, close time, entry count, and the
 *                                           high and winning bucket once settled. Other people's chances are never shown.
 *   POST /api/bucket-forecasts/forecast     wallet login. { stationAlias, day: 'YYYY-MM-DD', probs: [basis points] }:
 *                                           one per wallet and question, replaceable until the question closes
 *   GET  /api/bucket-forecasts/mine         wallet login. The wallet's forecasts with scores once settled.
 *   GET  /api/bucket-forecasts/leaderboard  ?window=7|30 (days). Ranked by mean exact loss per settled forecast,
 *                                           at least LEADERBOARD_MIN_FORECASTS; forecasters by public profile key.
 *
 * Who may play: the wallet kinds in BUCKET_FORECAST_WALLET_SCHEMES (default 12-word and passkey), read from the
 * login token's wallet_scheme. A token without one (older logins) is asked to sign in again.
 *
 * OFF unless BUCKET_FORECASTS_ENABLED=true (read per request; every path answers 404 while off). Needs
 * migration 0049_bucket_forecasts. Limits: 30 requests/min per client (shared Redis limiter) and 20 forecast
 * writes per 10 minutes per wallet (in memory).
 */
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { authenticateToken } from '../middleware/auth-middleware.js';
import type { Query } from '../services/forecast-verification/observed-verification.js';
import {
  ADDRESS_RE, BUCKET_COUNT, BUCKET_WIDTH_FP, CLOSE_OFFSET_S, DISPLAY_UNIT, LEADERBOARD_MIN_FORECASTS, LEADERBOARD_WINDOWS,
  bucketForecastsEnabled, bucketLabels, dayIso, fpToC, fpToF, localDayAt, openStationEntries, parseForecastInput, probsFitQuestion,
  RECENT_HALF_DAYS, rankLeaders, rankLeadersRecent, walletSchemes,
} from '../services/bucket-forecast/bucket-forecast.js';
import { sqlBucketStore, type BucketStore, type Question } from '../services/bucket-forecast/bucket-forecast-store.js';

export const BUCKET_FORECAST_RATE_LIMIT = { windowMs: 60 * 1000, maxRequests: 30, keyPrefix: 'ratelimit:bucket-forecast' };
export const WALLET_WRITES_PER_WINDOW = 20;
const WALLET_WINDOW_MS = 10 * 60 * 1000;
export const POINTS_NOTE = 'Points only. Nothing is paid or staked.';

export interface BucketForecastRouterDeps {
  store?: BucketStore;
  now?: () => number;
  rateLimit?: RequestHandler;
  authenticate?: RequestHandler;
  profileKey?: (address: string) => string | null;
}

async function defaultStore(): Promise<BucketStore> {
  const { pool } = await import('../../database/db.js');
  const query: Query = (sql, params) => pool.query(sql, params ?? []) as Promise<{ rows: any[] }>;
  return sqlBucketStore(query);
}

async function defaultRateLimit(): Promise<RequestHandler> {
  const mod = await import('../../shared/middleware/rate-limit-redis.js');
  return mod.createRateLimitMiddleware({ ...BUCKET_FORECAST_RATE_LIMIT, keyGenerator: mod.apiIpBudgetKey, message: 'Too many requests, please try again later.' });
}

async function defaultProfileKey(): Promise<(address: string) => string | null> {
  const mod = await import('../utils/contributor-alias.js');
  return mod.profileKeyFor;
}

const fail = (res: Response, status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  res.status(status).json({ success: false, error: { code, message, ...extra } });

type WalletRequest = Request & { user?: { address?: string; walletScheme?: string } };

const iso = (sec: number) => new Date(sec * 1000).toISOString();

function questionView(q: Question, entries: number, tab: 'today' | 'tomorrow') {
  const buckets = bucketLabels({ lo: q.loFp, width: q.widthFp, count: q.count });
  return {
    stationAlias: q.stationAlias, day: q.day, tab, status: q.status, closesAt: iso(q.closesAt), entries,
    variable: 'daily_high_temperature', displayUnit: DISPLAY_UNIT,
    buckets: buckets.map((b) => ({ index: b.index, labelF: b.labelF, labelC: b.labelC })),
    result: q.status === 'settled' && q.highFp !== null
      ? { highC: fpToC(q.highFp), highF: fpToF(q.highFp), bucket: q.outcome }
      : q.status === 'void' ? { void: true, reason: 'Too few hours of readings that day: no points for anyone.' } : null,
  };
}

export function createBucketForecastRouter(deps: BucketForecastRouterDeps = {}): express.Router {
  const router = express.Router();
  const now = deps.now ?? Date.now;
  const authenticate = deps.authenticate ?? authenticateToken;
  let storePromise: Promise<BucketStore> | null = null;
  const getStore = () => (storePromise ||= deps.store ? Promise.resolve(deps.store) : defaultStore());
  let keyPromise: Promise<(a: string) => string | null> | null = null;
  const getProfileKey = () => (keyPromise ||= deps.profileKey ? Promise.resolve(deps.profileKey) : defaultProfileKey());
  let limitPromise: Promise<RequestHandler> | null = null;
  const getLimit = () => {
    if (!limitPromise) {
      limitPromise = deps.rateLimit ? Promise.resolve(deps.rateLimit) : defaultRateLimit();
      limitPromise.catch(() => { limitPromise = null; });
    }
    return limitPromise;
  };
  const walletWindows = new Map<string, { start: number; used: number }>();
  const chargeWallet = (address: string): boolean => {
    const at = now();
    if (walletWindows.size > 10_000) for (const [k, w] of walletWindows) if (at - w.start >= WALLET_WINDOW_MS) walletWindows.delete(k);
    const w = walletWindows.get(address);
    if (!w || at - w.start >= WALLET_WINDOW_MS) { walletWindows.set(address, { start: at, used: 1 }); return true; }
    if (w.used >= WALLET_WRITES_PER_WINDOW) return false;
    w.used += 1;
    return true;
  };

  router.use((req: Request, res: Response, next: NextFunction) => {
    if (!bucketForecastsEnabled()) return void res.status(404).json({ error: 'Not found' });
    res.set('Cache-Control', 'no-store');
    getLimit().then((limit) => limit(req, res, next), () => fail(res, 503, 'RATE_LIMIT_UNAVAILABLE', 'Bucket forecasts are unavailable, please try again later.'));
  });

  const handle = (fn: (req: WalletRequest, res: Response, store: BucketStore) => Promise<unknown>): RequestHandler => (req, res) => {
    getStore().then((store) => fn(req as WalletRequest, res, store)).catch(() => {
      if (!res.headersSent) fail(res, 503, 'UNAVAILABLE', 'Bucket forecasts are unavailable right now.');
    });
  };

  const walletOf = (req: WalletRequest): string | null => {
    const address = typeof req.user?.address === 'string' ? req.user.address.toLowerCase() : '';
    return ADDRESS_RE.test(address) ? address : null;
  };

  router.get('/status', handle(async (_req, res, store) => {
    const stations = await store.stations(openStationEntries());
    res.json({
      enabled: true, variable: 'daily_high_temperature', bucketWidthC: Number(BUCKET_WIDTH_FP) / 100, bucketCount: BUCKET_COUNT,
      displayUnit: DISPLAY_UNIT, walletSchemes: walletSchemes(), closes: CLOSE_OFFSET_S === 0 ? 'local_day_start' : `local_day_start+${CLOSE_OFFSET_S}s`,
      stations: stations.map((s) => s.stationAlias), note: POINTS_NOTE,
    });
  }));

  router.get('/questions', handle(async (_req, res, store) => {
    const stations = await store.stations(openStationEntries());
    const nowSec = Math.floor(now() / 1000);
    const want = new Map<string, 'today' | 'tomorrow'>();
    const days = new Set<string>();
    for (const s of stations) {
      const today = localDayAt(s.lonTenths, nowSec);
      want.set(`${s.stationId}|${dayIso(today)}`, 'today');
      want.set(`${s.stationId}|${dayIso(today + 1)}`, 'tomorrow');
      days.add(dayIso(today)); days.add(dayIso(today + 1));
    }
    const rows = await store.questionsOn(stations.map((s) => s.stationId), [...days]);
    const out = [];
    for (const q of rows) {
      const tab = want.get(`${q.stationId}|${q.day}`);
      if (!tab) continue;
      out.push(questionView(q, await store.entries(q.stationId, q.day), tab));
    }
    res.json({ questions: out, note: POINTS_NOTE });
  }));

  router.post('/forecast', express.json({ limit: '2kb' }), authenticate, handle(async (req, res, store) => {
    const forecaster = walletOf(req);
    if (!forecaster) return fail(res, 401, 'WALLET_REQUIRED', 'Log in with your wallet to make a forecast.');
    const scheme = req.user?.walletScheme;
    if (typeof scheme !== 'string') return fail(res, 403, 'WALLET_SCHEME_UNKNOWN', 'Sign in again with your wallet to play.');
    if (!(walletSchemes() as string[]).includes(scheme)) return fail(res, 403, 'WALLET_SCHEME_NOT_ALLOWED', 'This kind of wallet cannot play bucket forecasts.');
    const input = parseForecastInput(req.body ?? {});
    if (input.ok === false) return fail(res, input.status, input.code, input.message);
    if (!chargeWallet(forecaster)) return fail(res, 429, 'TOO_MANY_FORECASTS', 'Too many changes. Wait a few minutes.');
    const stations = await store.stations(openStationEntries());
    const station = stations.find((s) => s.stationAlias === input.value.stationAlias);
    if (!station) return fail(res, 404, 'STATION_NOT_OPEN', 'This station has no bucket forecasts.');
    const day = dayIso(input.value.day);
    const q = await store.question(station.stationId, day);
    if (!q) return fail(res, 404, 'QUESTION_NOT_FOUND', 'There is no question for this station and day.');
    const nowSec = Math.floor(now() / 1000);
    if (q.status !== 'open' || nowSec >= q.closesAt) return fail(res, 409, 'QUESTION_CLOSED', 'This question has closed.', { closesAt: iso(q.closesAt) });
    if (!probsFitQuestion({ lo: q.loFp, width: q.widthFp, count: q.count }, input.value.probs)) {
      return fail(res, 400, 'VALIDATION_ERROR', `Give one chance per bucket (${q.count}), adding up to 100 %.`);
    }
    const saved = await store.upsertForecast({ stationId: station.stationId, day, forecaster, walletScheme: scheme, probs: input.value.probs }, nowSec);
    if (!saved) return fail(res, 409, 'QUESTION_CLOSED', 'This question has closed.', { closesAt: iso(q.closesAt) });
    return res.json({ stationAlias: station.stationAlias, day, probs: input.value.probs.map(Number), closesAt: iso(q.closesAt), note: POINTS_NOTE });
  }));

  router.get('/mine', authenticate, handle(async (req, res, store) => {
    const forecaster = walletOf(req);
    if (!forecaster) return fail(res, 401, 'WALLET_REQUIRED', 'Log in with your wallet to see your forecasts.');
    const rows = await store.mine(forecaster, 60);
    res.json({
      forecasts: rows.map((f) => {
        const q = { lo: f.question.loFp, width: f.question.widthFp, count: f.question.count };
        return {
          stationAlias: f.stationAlias, day: f.day, probs: f.probs.map(Number), submittedAt: iso(f.submittedAt), closesAt: iso(f.question.closesAt),
          status: f.question.status, buckets: bucketLabels(q).map((b) => ({ index: b.index, labelF: b.labelF, labelC: b.labelC })),
          result: f.question.status === 'settled' && f.question.highFp !== null && f.points !== null
            ? { highC: fpToC(f.question.highFp), highF: fpToF(f.question.highFp), bucket: f.question.outcome, points: f.points,
              // The chance you gave the bucket that happened (basis points), from the stored forecast.
              chanceOnOutcome: Number(f.probs[f.question.outcome ?? 0]) }
            : f.question.status === 'void' ? { void: true } : null,
        };
      }),
      note: POINTS_NOTE,
    });
  }));

  router.get('/leaderboard', handle(async (req, res, store) => {
    const window = Number(req.query.window ?? 7);
    if (!(LEADERBOARD_WINDOWS as readonly number[]).includes(window)) return fail(res, 400, 'VALIDATION_ERROR', `window must be one of ${LEADERBOARD_WINDOWS.join(', ')}`);
    const order = req.query.order ?? 'all';
    if (order !== 'all' && order !== 'recent') return fail(res, 400, 'VALIDATION_ERROR', 'order must be all or recent');
    const nowSec = Math.floor(now() / 1000);
    const toDay = Math.floor(nowSec / 86_400);
    const scored = await store.scoredSince(dayIso(toDay - window), dayIso(toDay));
    const rows = order === 'recent' ? rankLeadersRecent(scored, toDay) : rankLeaders(scored);
    const key = await getProfileKey();
    res.json({
      window, minForecasts: LEADERBOARD_MIN_FORECASTS,
      leaders: rows.slice(0, 50).map((r, i) => ({
        rank: i + 1, profileKey: key(r.forecaster), forecasts: r.forecasts,
        // Display only: the order comes from the exact mean loss.
        meanPoints: Math.round(r.pointsSum / r.forecasts),
      })),
      ...(order === 'recent' ? { order, recentHalfDays: RECENT_HALF_DAYS } : {}),
      note: POINTS_NOTE,
    });
  }));

  return router;
}

export default createBucketForecastRouter();
