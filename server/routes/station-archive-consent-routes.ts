/**
 * The owner's yes or no to the permanent public archive (services/station-archive-consent.ts).
 *
 *   GET  /api/station-archive-consent/:alias   the notice, the current answer and what the device must sign. Owner only.
 *   POST /api/station-archive-consent/:alias   one signed answer. The signature is the authorization; no login needed,
 *                                              so an owner can always stop.
 *
 * Off unless STATION_ARCHIVE_CONSENT_ENABLED=true (404 otherwise). It accepts no yes while the notice is a draft, but
 * always a stop.
 * Stations are addressed by alias only. This route logs nothing and never puts an id or address in an error.
 */
import express, { type Request, type Response } from 'express';
import { peekWalletAccessSubject } from '../middleware/authMiddleware.js';
import {
  CONSENT_MAX_VALIDITY_SECONDS, DEFAULT_NOTICE_RULES, firstArchivedDay, isHeld, isRefusal, latestConsent, latestHold, noticeKindOf, noticeReady,
  noticeSha256, positionOf, submitConsent, whyNoYes, type ChainStation, type ConsentPool, type NoticeRules, type ReadChainStation, type Refusal,
} from '../services/station-archive-consent.js';
import { readChainStation as defaultReadChainStation } from '../services/station-archive-chain.js';
import { resolveWebsiteStationChain, type WebsiteStationChain } from '../services/website-station-chain-registration.js';
import { createWindowCounter, rateLimitKey } from '../utils/rate-limit-key.js';
import { isStationAlias, resolveStationAlias } from '../utils/station-alias.js';

export interface StationArchiveConsentRouterDeps {
  pool?: ConsentPool;
  chain?: () => WebsiteStationChain | null;
  readChainStation?: ReadChainStation;
  walletOf?: (req: Request) => string | null;
  /** Unix seconds. */
  now?: () => number;
  rules?: NoticeRules;
  perMinute?: number;
}

const enabled = () => process.env.STATION_ARCHIVE_CONSENT_ENABLED === 'true';
const send = (res: Response, r: Refusal) => res.status(r.status).json({ success: false, error: { code: r.code, message: r.message } });
const NOT_FOUND: Refusal = { status: 404, code: 'NOT_FOUND', message: 'Not found' };
const UNAVAILABLE: Refusal = { status: 503, code: 'ARCHIVE_CONSENT_UNAVAILABLE', message: 'This is not available right now. Please try again later.' };

export function createStationArchiveConsentRouter(deps: StationArchiveConsentRouterDeps = {}): express.Router {
  const router = express.Router();
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const rules = deps.rules ?? DEFAULT_NOTICE_RULES;
  const walletOf = deps.walletOf ?? ((req: Request) => peekWalletAccessSubject(req));
  const readChainStation = deps.readChainStation ?? ((id: string) => defaultReadChainStation(id));
  const pool: ConsentPool = deps.pool ?? {
    query: async (sql, params) => (await import('../../database/index.js')).executeQuery(sql, params) as Promise<{ rows?: any[] }>,
  };
  const allowed = createWindowCounter(deps.perMinute ?? 20, 60_000, () => now() * 1000);

  /** Runs `answer` with the station's raw id. Any failure is one fixed 503. */
  const handle = (answer: (req: Request, res: Response, stationId: string, chain: WebsiteStationChain) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      res.set('Cache-Control', 'no-store');
      if (!enabled()) return send(res, NOT_FOUND);
      try {
        if (!allowed(rateLimitKey(String(req.ip ?? 'unknown')))) {
          return send(res, { status: 429, code: 'RATE_LIMITED', message: 'Too many requests, please try again later.' });
        }
        const chain = (deps.chain ?? resolveWebsiteStationChain)();
        if (!chain) return send(res, UNAVAILABLE);
        const alias = String(req.params.alias);
        const found = isStationAlias(alias)
          ? await resolveStationAlias(async (sql: string, params: unknown[]) => (await pool.query(sql, params)).rows ?? [], alias)
          : { status: 'not-found' };
        if (found.status !== 'found') return send(res, NOT_FOUND);
        return await answer(req, res, (found as { stationId: string }).stationId, chain);
      } catch {
        if (!res.headersSent) send(res, UNAVAILABLE);
        return undefined;
      }
    };

  router.get('/:alias', handle(async (req, res, stationId, chain) => {
    const wallet = walletOf(req);
    if (!wallet) return send(res, { status: 401, code: 'WALLET_LOGIN_REQUIRED', message: 'Sign in with the wallet that owns this station.' });
    const last = await latestConsent(pool, stationId);
    const mine = last?.ownerAddress === wallet ? last : null; // a new owner starts without an answer
    const saidYes = mine?.answer === 'yes';
    let station: ChainStation | null = null;
    let chainKnown = true;
    try {
      station = await readChainStation(stationId);
    } catch {
      chainKnown = false;
    }
    // Whoever said yes can always get what it takes to stop, even while the chain cannot be read.
    if (chainKnown ? station?.ownerAddress !== wallet : !saidYes) return send(res, chainKnown ? NOT_FOUND : UNAVAILABLE);
    const kind = noticeKindOf(stationId);
    if (!kind) return res.json({ success: true, needsNewId: true, message: 'This station needs a new ID before it can join the archive.' });
    const ready = noticeReady(rules);
    if (!ready && !saidYes) return send(res, { status: 503, code: 'NOTICE_NOT_FINAL', message: 'The archive notice is not final yet.' });
    // Without a final notice, a stop is signed with the one the owner agreed to.
    const version = ready ? rules.current : mine!.noticeVersion;
    const paragraphs = rules.notices[version][kind];
    const held = saidYes && isHeld(mine!, await latestHold(pool, stationId));
    const changed = saidYes && station !== null && station.ownerNonce !== mine!.ownerNonce;
    const inForce = saidYes && ready && !held && !changed && mine!.noticeVersion === version
      && mine!.noticeSha256 === noticeSha256(paragraphs);
    // An unreadable check must not take the page away from an owner who wants to stop.
    const why = whyNoYes(station, await positionOf({ pool, now }, stationId).catch(() => 'unknown' as const));
    return res.json({
      success: true,
      needsNewId: false,
      answer: mine?.answer ?? null,
      answeredAt: mine?.receivedAt ?? null,
      /** False whenever a new yes is needed first, and while the chain cannot confirm the station. */
      archiving: inForce && why === null,
      canSayYes: ready && why === null,
      /** One plain sentence for the owner when the station itself cannot join, else null. */
      cannotJoinBecause: why?.message ?? null,
      stoppedByHand: held,
      stationChanged: changed,
      firstArchivedDay: inForce ? firstArchivedDay(mine!.receivedAt) : null,
      notice: { kind, version, sha256: noticeSha256(paragraphs), paragraphs },
      sign: {
        chainId: chain.chainId, networkId: chain.networkId, stationId, ownerAddress: wallet,
        counter: (last?.counter ?? 0) + 1, maxValiditySeconds: CONSENT_MAX_VALIDITY_SECONDS, serverTime: now(),
      },
    });
  }));

  router.post('/:alias', express.json({ limit: '4kb' }), handle(async (req, res, stationId, chain) => {
    const result = await submitConsent({ pool, chain, readChainStation, now, rules }, stationId, req.body);
    if (isRefusal(result)) return send(res, result);
    return res.status(201).json({
      success: true, answer: result.answer,
      firstArchivedDay: result.answer === 'yes' ? firstArchivedDay(result.receivedAt) : null,
    });
  }));

  // A body that is not JSON (or too large) gets a fixed answer, never the parser's text.
  router.use((error: unknown, _req: Request, res: Response, next: express.NextFunction) => {
    if (res.headersSent) return next(error);
    return send(res, enabled() ? { status: 400, code: 'INVALID_ANSWER', message: 'The answer is malformed.' } : NOT_FOUND);
  });
  return router;
}

export default createStationArchiveConsentRouter();
