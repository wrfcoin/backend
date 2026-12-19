/**
 * Public network status read (owner decision 2026-11-01: Grafana/Prometheus stay a private operator
 * cockpit; the public gets a status page in the site's own style serving a few safe numbers).
 *
 *   GET /api/public/network-status
 *
 * Only aggregate numbers, all read from the chain node with the backend's Reader credential:
 *
 *   blocks     tip height, when the tip was made and how long ago, blocks made in the last hour and the
 *              last day against the ~77 s cadence (NETWORK_STATUS_TARGET_BLOCK_SECONDS), and the longest
 *              gap between the newest 100 blocks. /network/info, /chain/blocks?limit=100 and, for the day
 *              count, a binary search of /chain/block/<h> timestamps (heights are immutable, so each one
 *              is read once and remembered).
 *   network    sync status and the node's peer count (/network/info). The chain and network ids are never
 *              copied from the node: only the configured public pair (888/testnet or 111/mainnet) is published, and
 *              only when the node reports exactly those. Never the peer id, the genesis hash or any address.
 *   producers  how many producers of the set in force signed a block in the newest 64 blocks
 *              (/network/producers?window=64). A producer_id is operator configuration, so it is never
 *              published: each producer is shown by its approved public alias (PUBLIC_PRODUCER_ALIASES,
 *              an explicit compiled-in allowlist) or else by an opaque "Producer A/B/C" (its place in the set).
 *              No ids, keys, payout addresses, hosts or IPs.
 *   nodePay    the current node-pay epoch and the newest PAID epoch among the last 8
 *              (/node/bonds/<zero> for the epoch, /node/settlement/<e>). The node prunes old paid epochs,
 *              so UNKNOWN is missing evidence, not "not paid". If a read of an epoch newer
 *              than the newest PAID one found fails, the answer is `partial` (lastPaidEpoch null,
 *              epochsUnread listed), never "none recently".
 *   upgrades   features scheduled but not yet active, with their activation heights (/network/upgrade),
 *              and a governance-signed upgrade notice when one is installed.
 *
 * Identity rule: every number here speaks for the configured network, so nothing is published unless the
 * node proved to be on it. If it reports another chain or network (or the configured pair is not a public
 * one), network is `{ status: "unverified" }` with null values and every other section is unavailable. If the
 * identity read fails, every section is unavailable.
 *
 * Honesty rules: a section whose reads fail is `{ status: "unavailable" }`; a value the node did not give
 * is null, never 0.
 *
 * Dormant unless NETWORK_STATUS_READ_ENABLED=true (read per request; 404 otherwise).
 *
 * Load: one snapshot per 60 s for every caller (single flight). A rebuild reads 1 network info +
 * 1 block list + up to 13 block headers (usually 1-2 once warm) + 1 producers + 1 epoch probe +
 * 8 settlements + 1 upgrade, under 30 node reads a minute. Per caller: 30 reads a minute per client
 * address (shared Redis limiter). The response is cacheable for 30 s.
 */
import express, { type Request, type RequestHandler, type Response } from 'express';

import { canonicalHash, expectedIdentity } from '../services/chain-identity.js';

type Row = Record<string, any>;
type Core4Response = { ok: boolean; status: number; payload: any };
export type Core4Fetch = (path: string, options?: Record<string, unknown>) => Promise<Core4Response>;

export interface NetworkStatusDeps {
  fetchCore4Json?: Core4Fetch;
  readerToken?: () => string | undefined;
  /** Test seam for PUBLIC_PRODUCER_ALIASES. */
  producerAliases?: Readonly<Record<string, string>>;
  now?: () => number;
  rateLimit?: RequestHandler;
}

export const NETWORK_STATUS_RATE_LIMIT = { windowMs: 60 * 1000, maxRequests: 30, keyPrefix: 'ratelimit:network-status' };
export const NETWORK_STATUS_SNAPSHOT_TTL_MS = 60_000;
export const NETWORK_STATUS_FAILURE_TTL_MS = 10_000;
export const DEFAULT_TARGET_BLOCK_SECONDS = 77;
export const RECENT_BLOCKS = 100;
export const PRODUCER_WINDOW_BLOCKS = 64;
export const SETTLEMENT_EPOCHS_SCANNED = 8;
export const MAX_PENDING_FEATURES = 24;
export const MAX_ACTIVE_FEATURES = 64;
const SETTLEMENT_STATES = new Set(['OPEN', 'PROVISIONAL', 'PAID', 'UNISSUED']);
/** The day search looks back at most this many blocks (~3.5 days at 77 s). */
export const DAY_SEARCH_SPAN = 4_000;
const HOUR_S = 3_600;
const DAY_S = 86_400;
const CALL_TIMEOUT_MS = 4_000;
const MAX_REMEMBERED_TIMES = 512;
const ZERO_ID = '0'.repeat(64);
const MAX_PRODUCERS = 26; // Public labels are Producer A through Z; larger sets are unavailable.
// Keep the historical testnet default. Never reflect arbitrary deployment or node strings.
function publicIdentity(info: Row) {
  const chainId = (process.env.WRFCOIN_CHAIN_ID ?? '888').trim();
  const networkId = (process.env.WRFCOIN_NETWORK_ID ?? 'testnet').trim();
  const known = (chainId === '888' && networkId === 'testnet') ||
    (chainId === '111' && networkId === 'mainnet');
  if (chainId === '111' || !!process.env.WRFCOIN_GENESIS_HASH) {
    const configured = expectedIdentity();
    if (!configured || configured.chain !== info.chain_id || configured.network !== info.network_id
        || canonicalHash(info.genesis_hash) !== configured.genesis) return null;
  }
  const matchesChain = info.chain_id === chainId || (chainId === '888' && info.chain_id === 888);
  return known && matchesChain && info.network_id === networkId
    ? { chainId, networkId }
    : null;
}

/**
 * Approved public producer aliases, keyed by core4 producer_id. Explicit allowlist: adding an entry is an
 * owner decision (docs/plans/DECISIONS.md). A producer_id not listed here is published only as
 * "Producer A/B/C", so hostnames, IPs or personal names in node configuration never reach the public.
 * Aliases must match the ordinal label, "Producer A/B/C".
 */
export const PUBLIC_PRODUCER_ALIASES: Readonly<Record<string, string>> = Object.freeze({});
export const PUBLIC_ALIAS_RE = /^Producer [A-Z]$/;

/** Public label for the producer at 0-based `index` of the set in force. */
export function publicProducerLabel(producerId: unknown, index: number, aliases: Readonly<Record<string, string>> = PUBLIC_PRODUCER_ALIASES): string {
  const alias = typeof producerId === 'string' && Object.prototype.hasOwnProperty.call(aliases, producerId) ? aliases[producerId] : undefined;
  const label = `Producer ${String.fromCharCode(65 + index)}`;
  // Labels follow the set's stable order, never a hostname or configured identity.
  if (typeof alias === 'string' && PUBLIC_ALIAS_RE.test(alias) && alias === label) return alias;
  return label;
}
const FEATURE_RE = /^[a-z0-9_]{1,64}$/;

const enabled = () => process.env.NETWORK_STATUS_READ_ENABLED === 'true';

export function targetBlockSeconds(): number {
  const raw = Number.parseInt(process.env.NETWORK_STATUS_TARGET_BLOCK_SECONDS ?? '', 10);
  return Number.isSafeInteger(raw) && raw >= 1 && raw <= 3_600 ? raw : DEFAULT_TARGET_BLOCK_SECONDS;
}

const fail = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ success: false, error: { code, message } });

async function defaultRateLimit(): Promise<RequestHandler> {
  const mod = await import('../../shared/middleware/rate-limit-redis.js');
  return mod.createRateLimitMiddleware({
    ...NETWORK_STATUS_RATE_LIMIT,
    keyGenerator: mod.apiIpBudgetKey,
    message: 'Too many network status requests, please try again later.',
  });
}

async function defaultFetch(): Promise<Core4Fetch> {
  const { fetchCore4Json } = await import('../../shared/core4-route-client.js');
  return fetchCore4Json as unknown as Core4Fetch;
}

function body(payload: any): Row | null {
  if (payload?.ok === false || payload?.success === false) return null;
  const data = payload && typeof payload === 'object' && payload.ok === true && 'data' in payload ? payload.data : payload;
  return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
}

function safeInt(value: unknown): number | null {
  if (typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function timeMs(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

const unavailable = { status: 'unavailable' as const };
const unverified = { status: 'unverified' as const, chainId: null, networkId: null, syncStatus: null, peerCount: null };

export type NetworkStatusSnapshot = {
  network: { status: 'ok'; chainId: string; networkId: string; syncStatus: string | null; peerCount: number | null } | typeof unverified | typeof unavailable;
  blocks:
    | {
        status: 'ok';
        targetBlockSeconds: number;
        tipHeight: number;
        lastBlockAt: string | null;
        lastBlockAgeSeconds: number | null;
        lastHour: { produced: number | null; expected: number };
        lastDay: { produced: number | null; expected: number; atLeast: boolean };
        longestGapSeconds: { value: number | null; overBlocks: number };
      }
    | typeof unavailable;
  producers:
    | { status: 'ok'; windowBlocks: number; total: number; online: number; members: Array<{ label: string; online: boolean; blocksInWindow: number; lastHeight: number | null }> }
    | typeof unavailable;
  nodePay:
    | { status: 'ok'; currentEpoch: number; lastPaidEpoch: number | null; epochsScanned: number[] }
    | { status: 'partial'; currentEpoch: number; lastPaidEpoch: null; epochsScanned: number[]; epochsUnread: number[] }
    | typeof unavailable;
  upgrades:
    | {
        status: 'ok';
        activeFeatures: number;
        evaluatedHeight: number | null;
        scheduleComplete: boolean;
        active: Array<{ feature: string; activationHeight: number; supported: boolean | null }>;
        pending: Array<{ feature: string; activationHeight: number; blocksRemaining: number | null; supported: boolean | null }>;
        signedNotice: { activationHeight: number; blocksRemaining: number | null } | null;
      }
    | typeof unavailable;
  checkedAt: string;
};

export function createNetworkStatusRouter(deps: NetworkStatusDeps = {}): express.Router {
  const router = express.Router();
  const now = deps.now ?? Date.now;
  const aliases = deps.producerAliases ?? PUBLIC_PRODUCER_ALIASES;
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

  // Keep old requests from populating the new chain's block-time search.
  type Memo = { configuration: string; times: Map<number, number>; dayFloor: number | null };
  const configuration = () => JSON.stringify([process.env.WRFCOIN_CHAIN_ID, process.env.WRFCOIN_NETWORK_ID,
    process.env.WRFCOIN_GENESIS_HASH, process.env.CORE4_API_URL, process.env.NETWORK_STATUS_TARGET_BLOCK_SECONDS]);
  let memo: Memo | null = null;
  let snapshot: { expiresAt: number; value: Promise<NetworkStatusSnapshot | null> } | null = null;

  /** Null when the node answered nothing. */
  async function build(token: string, book: Memo): Promise<NetworkStatusSnapshot | null> {
    const { times } = book;
    const fetchCore4Json = await getFetch();
    const get = async (path: string, query?: Record<string, unknown>): Promise<Row | null> => {
      try {
        const reply = await fetchCore4Json(path, {
          headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, timeoutMs: CALL_TIMEOUT_MS, ...(query ? { query } : {}),
        });
        return reply.ok ? body(reply.payload) : null;
      } catch {
        return null;
      }
    };
    const at = now();
    const target = targetBlockSeconds();

    const [info, recent, producersView, probe, upgrade] = await Promise.all([
      get('/network/info'),
      get('/chain/blocks', { limit: RECENT_BLOCKS }),
      get('/network/producers', { window: PRODUCER_WINDOW_BLOCKS }),
      get(`/node/bonds/${ZERO_ID}`),
      get('/network/upgrade'),
    ]);

    // Network. Without a matching identity stop here: the other reads may describe another chain, and
    // must not reach the remembered block times either.
    if (!info && !recent && !producersView && !probe && !upgrade) return null;
    const identity = info ? publicIdentity(info) : null;
    if (!info || !identity) {
      return {
        network: info ? unverified : unavailable,
        blocks: unavailable, producers: unavailable, nodePay: unavailable, upgrades: unavailable,
        checkedAt: new Date(at).toISOString(),
      };
    }
    const network: NetworkStatusSnapshot['network'] = {
      status: 'ok',
      ...identity,
      syncStatus: typeof info.sync_status === 'string' && /^[a-z_]{1,32}$/.test(info.sync_status) ? info.sync_status : null,
      peerCount: safeInt(info.peer_count),
    };

    // Blocks.
    let blocks: NetworkStatusSnapshot['blocks'] = unavailable;
    const list: Array<{ height: number; t: number }> = [];
    if (recent && Array.isArray(recent.blocks)) {
      for (const b of recent.blocks) {
        const h = safeInt(b?.height);
        const t = timeMs(b?.timestamp);
        if (h !== null && t !== null) { list.push({ height: h, t }); times.set(h, t); }
      }
      list.sort((a, b) => a.height - b.height);
    }
    const tip = safeInt(recent?.chain_height) ?? (list.length ? list[list.length - 1].height : null) ?? safeInt(info.chain_height);
    if (tip !== null && list.length > 0) {
      const newest = list[list.length - 1];
      const tipTime = newest.height === tip ? newest.t : null;
      let longest: number | null = null;
      for (let i = 1; i < list.length; i += 1) {
        if (list[i].height !== list[i - 1].height + 1) continue;
        const gap = Math.max(0, Math.round((list[i].t - list[i - 1].t) / 1000));
        if (longest === null || gap > longest) longest = gap;
      }
      const hourCut = at - HOUR_S * 1000;
      // The list holds the newest 100 blocks (~2 h at the target pace); if its oldest block is still
      // inside the hour the count is not complete, so it is unknown.
      const hourProduced = list[0].t <= hourCut || list[0].height <= 1 ? list.filter((b) => b.t > hourCut).length : null;
      const day = await countSince(get, tip, at - DAY_S * 1000, book);
      blocks = {
        status: 'ok',
        targetBlockSeconds: target,
        tipHeight: tip,
        lastBlockAt: tipTime === null ? null : new Date(tipTime).toISOString(),
        lastBlockAgeSeconds: tipTime === null ? null : Math.max(0, Math.round((at - tipTime) / 1000)),
        lastHour: { produced: hourProduced, expected: Math.floor(HOUR_S / target) },
        lastDay: { produced: day ? day.count : null, expected: Math.floor(DAY_S / target), atLeast: day ? day.atLeast : false },
        longestGapSeconds: { value: longest, overBlocks: list.length },
      };
    }
    while (times.size > MAX_REMEMBERED_TIMES) times.delete(times.keys().next().value as number);

    // Producers (approved aliases or opaque "Producer A/B/C" only; producer_id is never copied).
    let producers: NetworkStatusSnapshot['producers'] = unavailable;
    if (producersView && Array.isArray(producersView.producers) && producersView.producers.length <= MAX_PRODUCERS) {
      const windowTo = safeInt(producersView.activity_window?.to_height);
      const windowFrom = safeInt(producersView.activity_window?.from_height);
      const members = producersView.producers
        .slice(0, MAX_PRODUCERS)
        .map((p: Row, i: number) => {
          const last = safeInt(p?.last_produced_height);
          const count = safeInt(p?.blocks_in_window) ?? 0;
          const inWindow = last !== null && windowFrom !== null && windowTo !== null && last >= windowFrom && last <= windowTo;
          return { label: publicProducerLabel(p?.producer_id, i, aliases), online: count > 0 && inWindow, blocksInWindow: count, lastHeight: last };
        });
      producers = {
        status: 'ok',
        windowBlocks: safeInt(producersView.activity_window?.blocks_scanned) ?? PRODUCER_WINDOW_BLOCKS,
        total: members.length,
        online: members.filter((m: { online: boolean }) => m.online).length,
        members,
      };
    }

    // Node pay.
    let nodePay: NetworkStatusSnapshot['nodePay'] = unavailable;
    const epoch = probe ? safeInt(probe.epoch) : null;
    if (epoch !== null) {
      const epochs: number[] = [];
      for (let e = epoch; e >= 0 && epochs.length < SETTLEMENT_EPOCHS_SCANNED; e -= 1) epochs.push(e);
      const records = await Promise.all(epochs.map((e) => get(`/node/settlement/${e}`)));
      // Newest first: the answer is only complete if every epoch down to the first PAID one (or all of
      // them, when none is PAID) was read. A failed read is not "not paid".
      const scanned: number[] = [];
      const unread: number[] = [];
      let paid: number | null = null;
      for (let i = 0; i < epochs.length; i += 1) {
        const record = records[i];
        // UNKNOWN includes normally pruned PAID records. An HTTP 200 is not evidence of no payment.
        if (!record || safeInt(record.epoch) !== epochs[i] || !SETTLEMENT_STATES.has(record.status)) {
          unread.push(epochs[i]); continue;
        }
        scanned.push(epochs[i]);
        if (records[i]?.status === 'PAID') { paid = epochs[i]; break; }
      }
      if (scanned.length > 0 || unread.length > 0) {
        nodePay = unread.length === 0
          ? { status: 'ok', currentEpoch: epoch, lastPaidEpoch: paid, epochsScanned: scanned }
          : { status: 'partial', currentEpoch: epoch, lastPaidEpoch: null, epochsScanned: scanned, epochsUnread: unread };
      }
    }

    // Upgrades.
    let upgrades: NetworkStatusSnapshot['upgrades'] = unavailable;
    if (upgrade && upgrade.scheduled && Array.isArray(upgrade.scheduled.entries)) {
      const entries: Row[] = upgrade.scheduled.entries.filter((e: Row) => e && typeof e.feature === 'string' && FEATURE_RE.test(e.feature));
      const supported = (entry: Row): boolean | null => typeof entry.known === 'boolean' ? entry.known : null;
      const active = entries.filter((e) => e.active_at_next === true && safeInt(e.activation_height) !== null)
        .map((e) => ({ feature: e.feature as string, activationHeight: safeInt(e.activation_height) as number, supported: supported(e) }))
        .sort((a, b) => a.activationHeight - b.activationHeight || a.feature.localeCompare(b.feature));
      const pending = entries
        .filter((e) => e.active_at_next === false && safeInt(e.activation_height) !== null)
        .map((e) => ({ feature: e.feature as string, activationHeight: safeInt(e.activation_height) as number, blocksRemaining: safeInt(e.blocks_remaining), supported: supported(e) }))
        .sort((a, b) => a.activationHeight - b.activationHeight || a.feature.localeCompare(b.feature));
      const noticeHeight = safeInt(upgrade.activation_height);
      upgrades = {
        status: 'ok',
        activeFeatures: active.length,
        evaluatedHeight: safeInt(upgrade.scheduled.next_height),
        scheduleComplete: upgrade.scheduled.truncated === false && upgrade.scheduled.base_provisional === false
          && safeInt(upgrade.scheduled.next_height) !== null && upgrade.scheduled.total_entries === entries.length
          && entries.length === upgrade.scheduled.entries.length && new Set(entries.map((e) => e.feature)).size === entries.length
          && active.length + pending.length === entries.length && active.length <= MAX_ACTIVE_FEATURES && pending.length <= MAX_PENDING_FEATURES,
        active: active.slice(0, MAX_ACTIVE_FEATURES),
        pending: pending.slice(0, MAX_PENDING_FEATURES),
        signedNotice: noticeHeight === null ? null : { activationHeight: noticeHeight, blocksRemaining: safeInt(upgrade.blocks_remaining) },
      };
    }

    return { network, blocks, producers, nodePay, upgrades, checkedAt: new Date(at).toISOString() };
  }

  /**
   * Blocks made after `cutoff`: the lowest height newer than the cutoff, found by binary search over block
   * timestamps between the remembered floor (or tip - DAY_SEARCH_SPAN) and the tip. `atLeast` when even
   * the search's lowest height is newer (the day holds more than the span). Null when a read fails.
   */
  async function countSince(get: (path: string) => Promise<Row | null>, tip: number, cutoff: number, book: Memo): Promise<{ count: number; atLeast: boolean } | null> {
    const timeAt = async (h: number): Promise<number | null> => {
      const known = book.times.get(h);
      if (known !== undefined) return known;
      const b = await get(`/chain/block/${h}`);
      const t = b && safeInt(b.height) === h ? timeMs(b.timestamp) : null;
      if (t !== null) book.times.set(h, t);
      return t;
    };
    let lo = Math.max(1, tip - DAY_SEARCH_SPAN);
    if (book.dayFloor !== null && book.dayFloor >= lo && book.dayFloor <= tip) lo = book.dayFloor;
    const loTime = await timeAt(lo);
    if (loTime === null) return null;
    if (loTime > cutoff) {
      if (lo === book.dayFloor) { book.dayFloor = null; return countSince(get, tip, cutoff, book); }
      return { count: tip - lo + 1, atLeast: lo > 1 };
    }
    // Invariant: time(lo) <= cutoff; find the highest such height.
    const tipTime = await timeAt(tip);
    if (tipTime === null) return null;
    if (tipTime <= cutoff) { book.dayFloor = tip; return { count: 0, atLeast: false }; }
    // Gallop up from lo (the floor moves about one block per rebuild, so this is 1-2 reads once warm),
    // then bisect the bracket.
    let hi = tip;
    for (let step = 1; lo + step < tip; step *= 2) {
      const t = await timeAt(lo + step);
      if (t === null) return null;
      if (t > cutoff) { hi = lo + step; break; }
      lo += step;
    }
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const t = await timeAt(mid);
      if (t === null) return null;
      if (t <= cutoff) lo = mid;
      else hi = mid;
    }
    book.dayFloor = lo;
    return { count: tip - lo, atLeast: false };
  }

  function read(token: string): Promise<NetworkStatusSnapshot | null> {
    const at = now();
    const current = configuration();
    if (!memo || memo.configuration !== current) {
      snapshot = null;
      memo = { configuration: current, times: new Map(), dayFloor: null };
    }
    const selected = memo;
    if (snapshot && snapshot.expiresAt > at) return snapshot.value;
    const entry = { expiresAt: at + NETWORK_STATUS_SNAPSHOT_TTL_MS, value: Promise.resolve(null) as Promise<NetworkStatusSnapshot | null> };
    entry.value = build(token, selected).then((value) => {
      if (memo !== selected || configuration() !== current) return null;
      entry.expiresAt = now() + (value?.blocks.status !== 'ok' ? NETWORK_STATUS_FAILURE_TTL_MS : NETWORK_STATUS_SNAPSHOT_TTL_MS);
      return value;
    }, (error) => { entry.expiresAt = 0; throw error; });
    snapshot = entry;
    return entry.value;
  }

  router.get('/', (req, res, next) => {
    if (!enabled()) return res.status(404).json({ error: 'Not found' });
    getRateLimit().then(
      (limit) => limit(req, res, (err?: unknown) => (err ? next(err) : void handle(req, res))),
      () => fail(res, 503, 'RATE_LIMIT_UNAVAILABLE', 'Network status is unavailable, please try again later.'),
    );
  });

  async function handle(req: Request, res: Response) {
    if (Object.keys(req.query).length > 0) return fail(res, 400, 'VALIDATION_ERROR', 'This read takes no query parameters.');
    const token = readerToken();
    if (!token) return fail(res, 503, 'CORE4_READER_CREDENTIAL_UNCONFIGURED', 'Chain reads are unavailable on this server.');
    try {
      const value = await read(token);
      if (!value) {
        res.set('Cache-Control', 'no-store');
        return fail(res, 502, 'UPSTREAM_ERROR', 'The chain node could not answer.');
      }
      res.set('Cache-Control', 'public, max-age=30');
      return res.json(value);
    } catch {
      res.set('Cache-Control', 'no-store');
      return fail(res, 502, 'UPSTREAM_ERROR', 'The chain node could not answer.');
    }
  }

  return router;
}

export default createNetworkStatusRouter();
