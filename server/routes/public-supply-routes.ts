/**
 * Public supply reads for listing sites (CoinMarketCap / CoinGecko Annex C) and public verification:
 *
 *   GET /api/public/supply/total        -> bare JSON number in whole WRF (e.g. `12345.678` or `0`)
 *   GET /api/public/supply/circulating  -> bare JSON number in whole WRF (e.g. `12000.5` or `0`)
 *
 * Both values are computed directly from chain state (never from the backend database), using the
 * node's height-cached `GET /transactions/stake/metrics` endpoint with the backend's own Reader
 * credential (`WRFCOIN_READER_TOKEN`). The route carries no hardcoded chain or network id, so it
 * serves chain 888 (testnet) today and chain "001" (mainnet) unchanged once `CORE4_API_URL` points
 * to a mainnet node.
 *
 * Exact definitions (matching core4 `State::supply_ledger()` / `INV-SUPPLY-1`):
 *   - `circulating_base_units = total_spendable_balance`
 *       Sum of `account.spendable_balance` across all on-chain accounts. Strictly excludes:
 *         * locked node bonds / bond escrow accounts (`spendable_balance == 0`, `stake_locked == amount`),
 *         * locked protocol stake (`account.stake_locked`),
 *         * slashed / forfeiture sink balances (`spendable_balance == 0`, `stake_locked == balance`),
 *         * burned coins (transfer fee burns debit `balance` and `spendable_balance` directly),
 *         * any in-flight governance proposal deposits, paymaster deposits, treasury reserves, or
 *           shielded pool balances (all debited from `spendable_balance` while held).
 *   - `total_base_units = total_spendable_balance + total_stake_locked`
 *       Sum of all live on-chain account balances (spendable + locked bonds/escrow/stake), net of
 *       burned coins and excluding unissued/unclaimed future emission. On chain 888 and at mainnet
 *       launch, non-account pools (governance treasury, proposal deposits, paymaster deposits,
 *       shielded pool) are zero, so `total_spendable_balance + total_stake_locked` equals
 *       `SupplyLedger::held()`.
 *
 * Conversion to whole WRF uses exact BigInt division by `10^8` (`1 WRF = 100,000,000` base units),
 * trimming trailing fractional zeros and never passing through IEEE-754 floating point.
 *
 * Dormant unless `PUBLIC_SUPPLY_READ_ENABLED=true` (read per request; 404 otherwise).
 *
 * Load: both paths share one single-flight snapshot cached for 30 s (failures held for 5 s so a
 * down node is not hammered). Per caller: 30 reads per minute per client address (shared Redis
 * limiter, fail-closed 503 if unavailable). Successful responses are cacheable for 30 s
 * (`Cache-Control: public, max-age=30`); error responses are `no-store` and never fabricate `0`.
 */
import express, { type Request, type RequestHandler, type Response } from 'express';

type Core4Response = { ok: boolean; status: number; payload: any };
export type Core4Fetch = (path: string, options?: Record<string, unknown>) => Promise<Core4Response>;

export interface PublicSupplySnapshot {
  totalBaseUnits: bigint;
  circulatingBaseUnits: bigint;
  totalWrf: string;
  circulatingWrf: string;
}

type ReadResult =
  | { kind: 'ok'; value: PublicSupplySnapshot }
  | { kind: 'upstream_error' }
  | { kind: 'upstream_timeout' };

export interface PublicSupplyDeps {
  fetchCore4Json?: Core4Fetch;
  readerToken?: () => string | undefined;
  now?: () => number;
  /** `undefined` resolves the shared Redis limiter lazily. There is no "off" value: a missing limiter fails closed. */
  rateLimit?: RequestHandler;
}

export const PUBLIC_SUPPLY_RATE_LIMIT = {
  windowMs: 60 * 1000,
  maxRequests: 30,
  keyPrefix: 'ratelimit:public-supply',
};
export const PUBLIC_SUPPLY_CACHE_TTL_MS = 30_000;
export const PUBLIC_SUPPLY_FAILURE_TTL_MS = 5_000;
export const WRF_DECIMALS = 8;
export const BASE_UNITS_PER_WRF = 100_000_000n;

const CALL_TIMEOUT_MS = 4_000;
const BASE_UNITS_RE = /^(0|[1-9][0-9]{0,38})$/;

const enabled = () => process.env.PUBLIC_SUPPLY_READ_ENABLED === 'true';

const notFound = (res: Response) => {
  res.set('Cache-Control', 'no-store');
  return res.status(404).json({ error: 'Not found' });
};

const fail = (res: Response, status: number, code: string, message: string) => {
  res.set('Cache-Control', 'no-store');
  return res.status(status).json({ success: false, error: { code, message } });
};

/**
 * Format a non-negative base-unit integer (`1 WRF = 10^8` base units) as an exact bare decimal
 * JSON number literal in whole WRF with trailing fractional zeros stripped.
 */
export function formatBaseUnitsAsWrf(units: bigint): string {
  if (units < 0n) {
    throw new RangeError('base units must be non-negative');
  }
  const whole = units / BASE_UNITS_PER_WRF;
  const frac = units % BASE_UNITS_PER_WRF;
  if (frac === 0n) {
    return whole.toString();
  }
  const padded = frac.toString().padStart(WRF_DECIMALS, '0').replace(/0+$/, '');
  return `${whole.toString()}.${padded}`;
}

async function defaultRateLimit(): Promise<RequestHandler> {
  const mod = await import('../../shared/middleware/rate-limit-redis.js');
  return mod.createRateLimitMiddleware({
    ...PUBLIC_SUPPLY_RATE_LIMIT,
    keyGenerator: mod.apiIpBudgetKey,
    message: 'Too many supply requests, please try again later.',
  });
}

async function defaultFetch(): Promise<Core4Fetch> {
  const { fetchCore4Json } = await import('../../shared/core4-route-client.js');
  return fetchCore4Json as unknown as Core4Fetch;
}

const unwrap = (payload: any): Record<string, unknown> | null => {
  const data =
    payload && typeof payload === 'object' && ('ok' in payload || 'success' in payload) && 'data' in payload
      ? payload.data
      : payload;
  return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
};

const isTimeout = (error: unknown) => {
  const e = error as { name?: string; code?: string } | null;
  return e?.name === 'AbortError' || e?.name === 'TimeoutError' || e?.code === 'ETIMEDOUT';
};

function hasNonEmptyQuery(req: Request): boolean {
  if (Object.keys(req.query).length > 0) return true;
  const raw = req.originalUrl ?? req.url ?? '';
  const qIndex = raw.indexOf('?');
  return qIndex !== -1 && raw.slice(qIndex + 1).length > 0;
}

export function createPublicSupplyRouter(deps: PublicSupplyDeps = {}): express.Router {
  const router = express.Router();
  const now = deps.now ?? Date.now;
  const readerToken = deps.readerToken ?? (() => process.env.WRFCOIN_READER_TOKEN?.trim() || undefined);

  let fetchPromise: Promise<Core4Fetch> | null = null;
  const getFetch = () => (fetchPromise ||= deps.fetchCore4Json ? Promise.resolve(deps.fetchCore4Json) : defaultFetch());

  let rateLimitPromise: Promise<RequestHandler> | null = null;
  const getRateLimit = () => {
    if (!rateLimitPromise) {
      rateLimitPromise = deps.rateLimit ? Promise.resolve(deps.rateLimit) : defaultRateLimit();
      rateLimitPromise.catch(() => { rateLimitPromise = null; });
    }
    return rateLimitPromise;
  };

  let snapshot: { expiresAt: number; value: Promise<ReadResult> } | null = null;

  async function load(token: string): Promise<ReadResult> {
    try {
      const fetchCore4Json = await getFetch();
      // Only the server credential: no caller header reaches a shared cached read.
      const reply = await fetchCore4Json('/transactions/stake/metrics', {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        timeoutMs: CALL_TIMEOUT_MS,
      });
      if (!reply.ok) return { kind: 'upstream_error' };
      const data = unwrap(reply.payload);
      if (!data) return { kind: 'upstream_error' };

      const spendableRaw = data.total_spendable_balance;
      const lockedRaw = data.total_stake_locked;
      if (
        typeof spendableRaw !== 'string' ||
        !BASE_UNITS_RE.test(spendableRaw) ||
        typeof lockedRaw !== 'string' ||
        !BASE_UNITS_RE.test(lockedRaw)
      ) {
        return { kind: 'upstream_error' };
      }

      const circulatingBaseUnits = BigInt(spendableRaw);
      const lockedBaseUnits = BigInt(lockedRaw);
      const totalBaseUnits = circulatingBaseUnits + lockedBaseUnits;

      return {
        kind: 'ok',
        value: {
          totalBaseUnits,
          circulatingBaseUnits,
          totalWrf: formatBaseUnitsAsWrf(totalBaseUnits),
          circulatingWrf: formatBaseUnitsAsWrf(circulatingBaseUnits),
        },
      };
    } catch (error) {
      return { kind: isTimeout(error) ? 'upstream_timeout' : 'upstream_error' };
    }
  }

  function read(token: string): Promise<ReadResult> {
    const at = now();
    if (snapshot && snapshot.expiresAt > at) return snapshot.value;
    const entry = {
      expiresAt: at + PUBLIC_SUPPLY_CACHE_TTL_MS,
      value: Promise.resolve({ kind: 'upstream_error' } as ReadResult),
    };
    entry.value = load(token).then(
      (result) => {
        entry.expiresAt = now() + (result.kind === 'ok' ? PUBLIC_SUPPLY_CACHE_TTL_MS : PUBLIC_SUPPLY_FAILURE_TTL_MS);
        return result;
      },
      () => {
        entry.expiresAt = 0;
        return { kind: 'upstream_error' } as ReadResult;
      },
    );
    snapshot = entry;
    return entry.value;
  }

  function serve(kind: 'total' | 'circulating'): RequestHandler {
    return (req, res, next) => {
      if (!enabled()) return notFound(res);
      getRateLimit().then(
        (limit) => limit(req, res, (err?: unknown) => (err ? next(err) : void handle(kind, req, res))),
        () => fail(res, 503, 'RATE_LIMIT_UNAVAILABLE', 'Supply reads are unavailable, please try again later.'),
      );
    };
  }

  async function handle(kind: 'total' | 'circulating', req: Request, res: Response) {
    if (hasNonEmptyQuery(req)) {
      return fail(res, 400, 'VALIDATION_ERROR', 'This read takes no query parameters.');
    }
    const token = readerToken();
    if (!token) {
      return fail(res, 503, 'CORE4_READER_CREDENTIAL_UNCONFIGURED', 'Chain reads are unavailable on this server.');
    }
    const result = await read(token);
    if (result.kind === 'ok') {
      res.set('Cache-Control', 'public, max-age=30');
      const body = kind === 'total' ? result.value.totalWrf : result.value.circulatingWrf;
      return res.status(200).type('application/json; charset=utf-8').send(body);
    }
    if (result.kind === 'upstream_timeout') {
      return fail(res, 504, 'UPSTREAM_TIMEOUT', 'The chain node did not answer in time.');
    }
    return fail(res, 502, 'UPSTREAM_ERROR', 'The chain node could not answer.');
  }

  router.get('/total', serve('total'));
  router.get('/circulating', serve('circulating'));

  return router;
}

export default createPublicSupplyRouter();
