/**
 * Station insights for the station's owner (Epic 8).
 *
 *   GET /api/stations/:alias/compare/history   how the station has compared with the nearest
 *                                              National Weather Service station over 30 days
 *                                              (with `reporting`: gaps and usually quiet hours, when
 *                                              STATION_UPTIME_ENABLED=true)
 *   GET /api/stations/:alias/site-check        a private hint that the station's readings have
 *                                              started to look like a different place, or that
 *                                              the height they entered does not fit its pressure
 *   GET /api/stations/:alias/reading-check     private advice when recent readings look like a
 *                                              sensor needs attention
 *
 * Owner only. A comparison over time says things like "this station usually reads 3 degrees
 * warm", which is for the person who runs the station, not for the public page. The caller must
 * be logged in as the wallet that owns the station (weather_stations.owner_address), or carry the
 * operator bearer (not the reader bearer: a reader credential is for node reads, not for seeing
 * an owner's private view):
 *
 *   feature off                -> 404, fixed body {error: {code: 'NOT_FOUND'}} and no database read
 *   unknown alias              -> 404
 *   no wallet login            -> 401
 *   a different wallet         -> 403
 *
 * Responses are `Cache-Control: private, no-store` and carry no station id, owner, wallet or
 * coordinate. Errors are fixed text.
 *
 * compare/history: OFF unless STATION_COMPARE_HISTORY_ENABLED=true (needs migration 0046, see
 * services/station-compare-history.ts). site-check: OFF unless STATION_SITE_CHECK_ENABLED=true
 * (reads the same table, see services/station-site-check.ts). reading-check: OFF unless
 * STATION_READING_CHECK_ENABLED=true (newest chain readings, plus the same table when
 * compare/history is on, see services/station-reading-check.ts).
 */
import express from 'express';
import { peekWalletSubject } from '../middleware/authMiddleware.js';
import { hasOperatorToken } from '../middleware/operator-token-auth.js';
import { isStationAlias, resolveStationAlias } from '../utils/station-alias.js';
import { createWindowCounter, rateLimitKey } from '../utils/rate-limit-key.js';
import {
  readSamples,
  stationCompareHistoryEnabled,
  summarizeHistory,
  type Query,
} from '../services/station-compare-history.js';
import { BEFORE_DAYS, RECENT_DAYS, checkSite, enteredHeightFromRow, stationSiteCheckEnabled } from '../services/station-site-check.js';
import { SAMPLE_DAYS, checkReadings, stationReadingCheckEnabled } from '../services/station-reading-check.js';
import { getDefaultChainTailReader, type ChainTailReader } from '../services/chain-station-tail.js';
import { readReportingGaps, stationUptimeEnabled } from '../services/station-uptime.js';

type DbExecutor = { execute: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };

export const STATION_OWNER_SQL = 'SELECT lower(trim(owner_address)) AS owner_address FROM weather_stations WHERE station_id = $1 LIMIT 1';

/** Only the three fields the site check needs; the rest of the metadata is never read here. */
export const STATION_HEIGHT_SQL = `SELECT metadata->>'elevation_m' AS elevation_m, metadata->>'elevation_source' AS elevation_source,
  metadata->>'pressure_kind' AS pressure_kind FROM weather_stations WHERE station_id = $1 LIMIT 1`;

type Problem = { status: number; code: string; message: string };
const NOT_FOUND: Problem = { status: 404, code: 'NOT_FOUND', message: 'not found' };
const fail = (res: express.Response, p: Problem) => res.status(p.status).json({ error: { code: p.code, message: p.message } });

export function createStationOwnerInsightsRouter(deps: {
  db?: DbExecutor;
  now?: () => number;
  /** Verified wallet login of the caller, lowercased; defaults to the JWT subject. */
  walletOf?: (req: express.Request) => string | null;
  isOperator?: (req: express.Request) => boolean;
  historyEnabled?: () => boolean;
  siteCheckEnabled?: () => boolean;
  readingCheckEnabled?: () => boolean;
  /** Newest chain readings; the process-wide cached reader the station page already uses. */
  chainTail?: Pick<ChainTailReader, 'latest'>;
  uptimeEnabled?: () => boolean;
  limits?: { readPerIp?: number; windowMs?: number };
} = {}): express.Router {
  const router = express.Router();
  const now = deps.now ?? Date.now;
  const db: DbExecutor = deps.db ?? {
    execute: async (sql, params) => (await import('../../database/index.js')).executeQuery(sql, params),
  };
  const query: Query = (sql, params) => db.execute(sql, params) as Promise<{ rows: any[] }>;
  const walletOf = deps.walletOf ?? ((req: express.Request) => peekWalletSubject(req));
  const isOperator = deps.isOperator ?? ((req: express.Request) => hasOperatorToken(req));
  const historyEnabled = deps.historyEnabled ?? stationCompareHistoryEnabled;
  const siteCheckEnabled = deps.siteCheckEnabled ?? stationSiteCheckEnabled;
  const readingCheckEnabled = deps.readingCheckEnabled ?? stationReadingCheckEnabled;
  const chainTail = deps.chainTail ?? getDefaultChainTailReader();
  const uptimeEnabled = deps.uptimeEnabled ?? stationUptimeEnabled;
  const readPerIp = createWindowCounter(deps.limits?.readPerIp ?? 60, deps.limits?.windowMs ?? 15 * 60_000, now);

  /**
   * Resolves the alias and checks the caller owns the station. Answers the request itself and
   * returns null when the caller may not see it. Order matters: the feature gate comes first so
   * a switched-off feature costs no database read.
   */
  async function ownedStation(req: express.Request, res: express.Response, enabled: () => boolean): Promise<string | null> {
    if (!enabled()) { fail(res, NOT_FOUND); return null; }
    res.set('Cache-Control', 'private, no-store');
    if (!readPerIp(rateLimitKey(String(req.ip ?? 'unknown')))) {
      fail(res, { status: 429, code: 'RATE_LIMITED', message: 'too many requests, try again later' });
      return null;
    }
    const raw = String(req.params.stationId ?? '');
    const operator = isOperator(req);
    let stationId: string | null = null;
    if (isStationAlias(raw)) {
      const resolved = await resolveStationAlias(async (sql: string, params: unknown[]) => (await db.execute(sql, params)).rows, raw);
      if (resolved.status === 'found') stationId = resolved.stationId;
    } else if (operator && /^[a-zA-Z0-9_-]{1,64}$/.test(raw)) {
      stationId = raw;
    }
    if (stationId === null) { fail(res, { status: 404, code: 'STATION_NOT_FOUND', message: 'unknown station' }); return null; }
    if (operator) return stationId;
    const wallet = walletOf(req);
    if (!wallet) { fail(res, { status: 401, code: 'LOGIN_REQUIRED', message: 'log in with the wallet that owns this station' }); return null; }
    const owner = (await db.execute(STATION_OWNER_SQL, [stationId])).rows[0]?.owner_address;
    if (typeof owner !== 'string' || owner.length === 0 || owner !== wallet) {
      fail(res, { status: 403, code: 'OWNER_ONLY', message: 'only the wallet that owns this station can see this' });
      return null;
    }
    return stationId;
  }

  const failSafe = (handler: (req: express.Request, res: express.Response) => Promise<unknown>) =>
    async (req: express.Request, res: express.Response) => {
      try {
        await handler(req, res);
      } catch {
        // Fixed text: an error message could carry SQL or the internal station id.
        if (!res.headersSent) fail(res, { status: 503, code: 'STATION_DATA_UNAVAILABLE', message: 'station data temporarily unavailable' });
      }
    };

  router.get('/stations/:stationId/compare/history', failSafe(async (req, res) => {
    const stationId = await ownedStation(req, res, historyEnabled);
    if (stationId === null) return;
    const samples = await readSamples(query, stationId, now());
    // Its own table and switch: when either is missing the comparison still answers, without `reporting`.
    const reporting = uptimeEnabled() ? await readReportingGaps(query, stationId, now()).catch(() => null) : null;
    res.json({ ...summarizeHistory(samples, Math.floor(now() / 1000)), ...(reporting ? { reporting } : {}), source: 'core4+nws' });
  }));

  router.get('/stations/:stationId/site-check', failSafe(async (req, res) => {
    const stationId = await ownedStation(req, res, siteCheckEnabled);
    if (stationId === null) return;
    const samples = await readSamples(query, stationId, now(), BEFORE_DAYS + RECENT_DAYS + 1);
    // Without it the other hints still answer.
    const height = await query(STATION_HEIGHT_SQL, [stationId]).then(r => enteredHeightFromRow(r.rows[0]), () => null);
    res.json({ ...checkSite(samples, Math.floor(now() / 1000), height), source: 'core4+nws' });
  }));

  router.get('/stations/:stationId/reading-check', failSafe(async (req, res) => {
    const stationId = await ownedStation(req, res, readingCheckEnabled);
    if (stationId === null) return;
    const tail = await chainTail.latest(stationId);
    if (tail.kind !== 'ok') throw new Error('chain readings unavailable');
    // Without the hourly pairs (sampler off, or its table missing) the other checks still run, and
    // the answer lists the ones that could not.
    const samples = historyEnabled()
      ? await readSamples(query, stationId, now(), SAMPLE_DAYS).catch(() => null)
      : null;
    res.json({ ...checkReadings(tail.items, samples, Math.floor(now() / 1000)), source: samples === null ? 'core4' : 'core4+nws' });
  }));

  return router;
}
