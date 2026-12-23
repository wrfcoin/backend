/**
 * Official weather warnings for a 0.1 degree square. No login: nothing here is tied to a person.
 *
 *   GET  /api/area-warnings/:square           warnings in force, when they were read, and the channels on offer
 *   POST /api/area-warnings/subscriptions     { square, hazards, channel, subscription | topic }
 *   POST /api/area-warnings/unsubscribe       { channel, endpoint | topic, square? }: holding the target is enough
 *
 * Messages go by browser push. ntfy is refused unless the operator gave warnings their own ntfy server.
 * A position finer than 0.1 degree is refused, so an exact point is never accepted, stored or passed on.
 * Dormant (503) unless AREA_WARNINGS_ENABLED=true; needs migration 0056.
 */
import express, { type Request, type RequestHandler, type Response } from 'express';
import type { Pool } from '../services/chain-rewards/store.js';
import { NTFY_TOPIC_RE, createDeliverer, isAllowedPushEndpoint, parseChannel, targetHash, type Deliverer } from '../services/payout-notify/channels.js';
import { HAZARDS, createWarningReader, officialUrl, type Hazard, type ReadWarnings, type WarningRead } from '../services/area-warnings/nws-warnings.js';
import { MAX_SQUARES, PASS_INTERVAL_MS, areaWarningChannels, areaWarningsEnabled } from '../services/area-warnings/notifier.js';
import { parseSquare, squareName, tenths, type Square } from '../services/area-warnings/square.js';

export const MAX_PER_TARGET = 3;
export const MAX_SUBSCRIPTIONS = 2000;
export const READ_TTL_MS = 5 * 60_000;
/** Page views may start this many NWS reads a minute in total; a square read in the last 5 minutes costs none. */
export const PAGE_READS_PER_MIN = 6;

export interface AreaWarningDeps { pool?: Pool; read?: ReadWarnings; deliverer?: Deliverer; rateLimit?: RequestHandler | null; now?: () => number }

const fail = (res: Response, status: number, code: string, message: string) => res.status(status).json({ success: false, error: { code, message } });

async function defaultRateLimit(): Promise<RequestHandler> {
  const mod = await import('../../shared/middleware/rate-limit-redis.js');
  return mod.createRateLimitMiddleware({ windowMs: 60_000, maxRequests: 20, keyPrefix: 'ratelimit:area-warnings', message: 'Too many requests, please try again later.' });
}

export function createAreaWarningRouter(deps: AreaWarningDeps = {}): express.Router {
  const router = express.Router();
  router.use(express.json({ limit: '4kb' }));
  const now = deps.now ?? Date.now;
  const read = deps.read ?? createWarningReader();
  const deliverer = deps.deliverer ?? createDeliverer({ config: () => areaWarningChannels() });
  const getPool = async (): Promise<Pool> => deps.pool ?? (await import('../../database/db.js')).pool as unknown as Pool;
  let limiter: Promise<RequestHandler | null> | null = null;
  const getLimiter = () => {
    if (deps.rateLimit !== undefined) return Promise.resolve(deps.rateLimit);
    limiter ??= defaultRateLimit();
    limiter.catch(() => { limiter = null; });
    return limiter;
  };
  const guarded = (handle: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!areaWarningsEnabled()) return fail(res, 503, 'AREA_WARNINGS_DISABLED', 'Area warnings are not switched on here.');
    getLimiter().then(limit => {
      const run = () => handle(req, res).catch(() => { if (!res.headersSent) fail(res, 503, 'AREA_WARNINGS_UNAVAILABLE', 'That did not work right now. Please try again.'); });
      if (!limit) return void run();
      limit(req, res, (err?: unknown) => (err ? next(err) : void run()));
    }, () => fail(res, 503, 'RATE_LIMIT_UNAVAILABLE', 'That did not work right now. Please try again.'));
  };

  const cache = new Map<string, { at: number; value: Promise<WarningRead> }>();
  let windowStart = 0;
  let windowReads = 0;
  /** null = the page's read budget for this minute is used up. */
  function readCached(square: Square): { at: number; value: Promise<WarningRead> } | null {
    const key = squareName(square);
    const hit = cache.get(key);
    if (hit && now() - hit.at < READ_TTL_MS) return hit;
    if (now() - windowStart >= 60_000) { windowStart = now(); windowReads = 0; }
    if (windowReads >= PAGE_READS_PER_MIN) return null;
    windowReads++;
    if (cache.size >= 500) cache.clear();
    const entry = { at: now(), value: read(square) };
    cache.set(key, entry);
    entry.value.catch(() => { if (cache.get(key) === entry) cache.delete(key); });
    return entry;
  }
  const busy = (res: Response) => { res.set('Retry-After', '60'); return fail(res, 503, 'WARNINGS_BUSY', 'Many places are being checked right now. Please try again in a minute.'); };
  const noAnswer = (res: Response) => fail(res, 502, 'WARNINGS_NOT_CHECKED', 'The National Weather Service did not answer, so warnings could not be checked.');

  router.get('/:square', guarded(async (req, res) => {
    const square = parseSquare(req.params.square);
    if (!square) return fail(res, 400, 'VALIDATION_ERROR', 'Give the area as latitude,longitude with at most one decimal.');
    const entry = readCached(square);
    if (!entry) return busy(res);
    let result: WarningRead;
    try { result = await entry.value; } catch { return noAnswer(res); }
    const cfg = areaWarningChannels();
    return res.json({
      square: squareName(square), covered: result.covered, checkedAt: new Date(entry.at).toISOString(), officialUrl: officialUrl(square),
      // A warning that ended since the read is not in force any more.
      warnings: result.covered ? result.warnings.filter(w => Date.parse(w.endsAt) > now())
        .map(({ event, hazard, headline, office, severity, startsAt, endsAt }) => ({ event, hazard, headline, office, severity, startsAt, endsAt })) : [],
      notify: { webPushPublicKey: cfg.webPush?.publicKey ?? null, ntfyServer: cfg.ntfyServer, checkEveryMinutes: PASS_INTERVAL_MS / 60_000 },
    });
  }));

  router.post('/subscriptions', guarded(async (req, res) => {
    const square = parseSquare(req.body?.square);
    if (!square) return fail(res, 400, 'VALIDATION_ERROR', 'Give the area as latitude,longitude with at most one decimal.');
    const raw: unknown = req.body?.hazards;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 3 || !raw.every(h => HAZARDS.includes(h))) return fail(res, 400, 'VALIDATION_ERROR', 'hazards must list rain, heat or wind.');
    const hazards = HAZARDS.filter(h => (raw as Hazard[]).includes(h));
    const parsed = parseChannel(req.body);
    if ('error' in parsed) return fail(res, 400, 'VALIDATION_ERROR', parsed.error);
    const cfg = areaWarningChannels();
    if (parsed.channel === 'webpush' ? !cfg.webPush : !cfg.ntfyServer) return fail(res, 409, 'CHANNEL_UNAVAILABLE', 'That channel is not set up on this server.');
    // Never promise warnings for a place the service does not cover.
    const entry = readCached(square);
    if (!entry) return busy(res);
    try { if (!(await entry.value).covered) return fail(res, 409, 'AREA_NOT_COVERED', 'The U.S. National Weather Service does not cover this area.'); } catch { return noAnswer(res); }

    const target = parsed.channel === 'webpush' ? parsed.target.endpoint : parsed.topic;
    const keys = parsed.channel === 'webpush' ? parsed.target : { p256dh: null, auth: null };
    const hash = targetHash(target);
    const at = [tenths(square.lat), tenths(square.lon)];
    const client = await (await getPool()).connect();
    let refused: 'mine' | 'full' | null = null;
    let existing = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['area_warning_subs']);
      const c = (await client.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE channel=$1 AND target_hash=$2)::int AS mine,
          count(*) FILTER (WHERE channel=$1 AND target_hash=$2 AND lat_e1=$3 AND lon_e1=$4)::int AS same,
          count(DISTINCT (lat_e1, lon_e1))::int AS squares, count(*) FILTER (WHERE lat_e1=$3 AND lon_e1=$4)::int AS here
        FROM area_warning_subscriptions`, [parsed.channel, hash, ...at])).rows[0];
      existing = c.same > 0;
      if (!existing && c.mine >= MAX_PER_TARGET) refused = 'mine';
      else if (!existing && (c.total >= MAX_SUBSCRIPTIONS || (c.here === 0 && c.squares >= MAX_SQUARES))) refused = 'full';
      else {
        await client.query(`INSERT INTO area_warning_subscriptions (lat_e1, lon_e1, hazards, channel, target, target_hash, p256dh, auth)
          VALUES ($1,$2,$3::text[],$4,$5,$6,$7,$8) ON CONFLICT (channel, target_hash, lat_e1, lon_e1)
          DO UPDATE SET hazards=EXCLUDED.hazards, p256dh=EXCLUDED.p256dh, auth=EXCLUDED.auth, consecutive_failures=0`,
        [...at, hazards, parsed.channel, target, hash, keys.p256dh, keys.auth]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally { client.release(); }
    if (refused === 'mine') return fail(res, 409, 'TOO_MANY_AREAS', `At most ${MAX_PER_TARGET} areas for one browser or topic. Turn one off first.`);
    if (refused === 'full') return fail(res, 503, 'SUBSCRIPTIONS_FULL', 'No new areas can be added right now.');
    // The first message proves the channel works, and tells a topic's readers what was switched on.
    if (existing) return res.json({ success: true, square: squareName(square), hazards, confirmed: null });
    const outcome = await deliverer.deliver({ channel: parsed.channel, target, ...keys }, {
      title: 'Weather warnings are on', url: officialUrl(square), tag: 'area-warnings-on', ntfyTag: 'white_check_mark',
      body: `Official: ${officialUrl(square)}\nYou will get National Weather Service warnings for ${squareName(square)} (${hazards.join(', ')}). They can arrive late or not at all, so keep another source too.`,
    });
    if (outcome === 'gone' || outcome === 'failed') {
      // A made-up address must not hold one of the places. Newer keys for the same browser are left alone.
      const c = await (await getPool()).connect();
      try {
        await c.query(`DELETE FROM area_warning_subscriptions WHERE channel=$1 AND target_hash=$2 AND lat_e1=$3 AND lon_e1=$4
          AND p256dh IS NOT DISTINCT FROM $5::text AND auth IS NOT DISTINCT FROM $6::text`, [parsed.channel, hash, ...at, keys.p256dh, keys.auth]);
      } finally { c.release(); }
      return fail(res, 409, 'CHANNEL_REJECTED', 'The first message was not accepted, so nothing was switched on.');
    }
    return res.status(201).json({ success: true, square: squareName(square), hazards, confirmed: outcome === 'delivered' });
  }));

  router.post('/unsubscribe', guarded(async (req, res) => {
    const b = req.body ?? {};
    const target = b.channel === 'webpush' && isAllowedPushEndpoint(b.endpoint) ? b.endpoint
      : b.channel === 'ntfy' && typeof b.topic === 'string' && NTFY_TOPIC_RE.test(b.topic) ? b.topic : null;
    const square = b.square === undefined ? null : parseSquare(b.square);
    if (target === null || (b.square !== undefined && !square)) return fail(res, 400, 'VALIDATION_ERROR', 'Give channel webpush with its endpoint, or channel ntfy with its topic, and optionally the area.');
    const client = await (await getPool()).connect();
    try {
      const rows = (await client.query(`DELETE FROM area_warning_subscriptions WHERE channel=$1 AND target_hash=$2
        AND ($3::int IS NULL OR (lat_e1=$3 AND lon_e1=$4::int)) RETURNING id`,
      [b.channel, targetHash(target), square ? tenths(square.lat) : null, square ? tenths(square.lon) : null])).rows;
      return res.json({ success: true, removed: rows.length });
    } finally { client.release(); }
  }));

  return router;
}

export default createAreaWarningRouter();
