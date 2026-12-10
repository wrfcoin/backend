/**
 * Automatic on-chain registration for stations connected on the website.
 *
 * Today a website station reaches the chain only through the operator export
 * and the owner's signed batch (website-station-export.ts). This module is the
 * automatic path: once the owner's wallet proof is stored, the backend proves
 * the station's device belongs to the owner through the owner's OWN brand
 * account, makes sure the same device was never registered before, and hands
 * one row to the station registrar service (infra
 * testnet/services/station-registrar). The service applies the testnet limits,
 * holds the request 24 h and has the online registrar key sign it under core4
 * `station_registrar_web_v1`. The manual batch keeps working unchanged: a
 * station it registers is simply seen as `on_chain` by the chain station sync.
 *
 * What "belongs to the owner" means here, in order:
 *  1. The logged-in wallet is the station's owner in `weather_stations`, and
 *     its stored ownership proof (a signature over core4's station ownership
 *     message, checked when it was stored) names this station and this wallet.
 *  2. The station's own brand credentials, validated with the brand when the
 *     station was connected and stored encrypted, still list the station's
 *     device (its MAC) on that account NOW, and the device has reported in the
 *     last 24 h. That read is brand-specific: each brand implements a
 *     `ProviderChecker` and registers it under its provider name, so this file
 *     never names a brand API.
 *  3. The device (provider + canonical device id) is not claimed by another
 *     station here, and no other station with the same device is on chain.
 *     A claim is `pending` while the registrar is asked and is released if it
 *     refuses or cannot be reached; it becomes `accepted` once the registrar
 *     holds the request. A pending claim left by a crash expires after
 *     CLAIM_PENDING_TTL; an accepted claim whose station still exists but never
 *     reached the chain expires after CLAIM_ACCEPTED_TTL. An accepted claim of
 *     a DELETED station never expires, so deleting a station does not free its
 *     device for a second automatic registration.
 *
 * What leaves the backend: the nine public row fields (coordinates already on
 * the 0.1 degree grid) and a salted hash of the device. The visitor's raw
 * network address is also sent, in X-Forwarded-For, so the registrar can apply
 * its per-address limit: the registrar keeps only a salted HMAC of it (of the
 * /64 for IPv6), for 30 days, and never logs or stores the address itself
 * (infra STATION_REGISTRAR.md). No device id, brand key or finer position is
 * sent. The
 * request is authenticated to the service with an HMAC over the exact body,
 * so nothing else on the internal network can skip the ownership check.
 *
 * OFF unless WEBSITE_STATION_AUTO_REGISTRATION_ENABLED=true, the website chain
 * registration is on, and the registrar URL, shared secret and device-hash salt
 * are set. Migration 0048 must be applied first.
 */
import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { isReservedMobileStationId } from '../../shared/mobile-station-messages.js';
import {
  ACTIVE_INGESTION_SQL,
  NEUTRAL_STATION_ID_RE,
  ownerAddressFromPubkey,
  websiteStationChainRegistrationEnabled,
  type ChainRegistrationPool,
  type ServiceResult,
  type WebsiteStationChain,
} from './website-station-chain-registration.js';
import {
  WEBSITE_EXPORT_DATA_QUALITY_TIER,
  WEBSITE_EXPORT_HARDWARE_MODEL,
  buildWebsiteExportArtifact,
  hasProviderCredentials,
  type ProviderCheck,
  type ProviderChecker,
  type WebsiteExportRow,
} from './website-station-export.js';

type Env = Record<string, string | undefined>;

/**
 * The brand-agnostic ownership check. A brand registers the same checker the
 * export uses: given the station's stored device id and (encrypted)
 * credentials, it asks the brand whether that device is on the account the
 * credentials open, and when it last reported.
 */
export type OwnershipVerifiers = ReadonlyMap<string, ProviderChecker>;

export interface AutoRegistrationConfig {
  chain: WebsiteStationChain;
  /** Base URL of the registrar service (internal network only). */
  registrarUrl: URL;
  /** Shared with the registrar service (STATION_REGISTRAR_WEB_SHARED_SECRET). */
  sharedSecret: string;
  /** Salt of the device hash; never leaves the backend. */
  deviceSalt: string;
}

export function websiteStationAutoRegistrationEnabled(env: Env = process.env): boolean {
  return env.WEBSITE_STATION_AUTO_REGISTRATION_ENABLED === 'true' && websiteStationChainRegistrationEnabled(env);
}

/** The configuration, or null when anything is missing or malformed: the path then stays shut. */
export function resolveAutoRegistrationConfig(
  chain: WebsiteStationChain | null,
  env: Env = process.env,
): AutoRegistrationConfig | null {
  if (!chain || !websiteStationAutoRegistrationEnabled(env)) return null;
  const sharedSecret = env.STATION_REGISTRAR_WEB_SHARED_SECRET ?? '';
  const deviceSalt = env.WEBSITE_STATION_DEVICE_HASH_SALT ?? '';
  if (sharedSecret.length < 32 || deviceSalt.length < 16) return null;
  let registrarUrl: URL;
  try {
    registrarUrl = new URL(env.STATION_REGISTRAR_URL ?? '');
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(registrarUrl.protocol) || registrarUrl.username || registrarUrl.password) return null;
  return { chain, registrarUrl, sharedSecret, deviceSalt };
}

/**
 * A device id with case and separators removed: a MAC becomes 12 hex, a uuid 32
 * hex. Letters past `f` are kept, so a brand whose device id is not hex still has
 * one distinct id.
 */
export function canonicalDeviceId(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase().replace(/[^0-9a-z]/g, '') : '';
}

/** Salted hash of one device. The raw device id never leaves the backend. */
export function deviceHash(salt: string, provider: string, deviceId: string): string {
  return createHmac('sha256', salt).update(`${provider}:${deviceId}`).digest('hex');
}

/**
 * One station the caller owns that is waiting with its proof stored, a neutral
 * id, a position and active ingestion, with the device id, the provider and
 * that provider's stored (still encrypted) credentials. $1 station id, $2 owner.
 */
export const SELECT_AUTO_CANDIDATE_SQL = `SELECT r.station_id, r.owner_address, r.owner_pubkey, r.ownership_signature,
            w.owner_address AS station_owner_address, w.is_active, w.latitude, w.longitude,
            w.metadata->>'mac' AS mac,
            lower(btrim(COALESCE(w.metadata->>'provider', 'ambient'))) AS provider,
            c.encrypted_api_key, c.key_iv, c.key_tag, c.encrypted_app_key, c.app_iv, c.app_tag
       FROM website_station_chain_registrations r
       JOIN weather_stations w ON w.station_id = r.station_id
       LEFT JOIN station_provider_credentials c
         ON c.station_id = w.station_id AND c.provider = lower(btrim(COALESCE(w.metadata->>'provider', 'ambient')))
      WHERE r.station_id = $1 AND r.owner_address = $2
        AND r.status = 'db_only'
        AND w.is_active = true
        AND lower(w.owner_address) = r.owner_address
        AND w.latitude IS NOT NULL AND w.longitude IS NOT NULL
        AND ${ACTIVE_INGESTION_SQL}
        AND r.station_id ~ '^pws-[0-9a-f]{16}$'
      LIMIT 1`;

/** A pending claim older than this was left by a request that never finished. */
export const CLAIM_PENDING_TTL = '1 hour';
/** An accepted claim whose station is not on chain this long after the hold has failed. */
export const CLAIM_ACCEPTED_TTL = '7 days';

/**
 * Claim a device for a station, as `pending`. Returns a row only when this
 * station now holds the claim: a new device, its own claim again (an accepted
 * one stays accepted), or another station's claim that has expired (see the
 * module comment). Otherwise no row: the device belongs to another station.
 * $1 device hash, $2 station, $3 provider.
 */
export const CLAIM_DEVICE_SQL = `INSERT INTO website_station_device_claims AS c (device_hash, station_id, provider, status)
     VALUES ($1, $2, $3, 'pending')
     ON CONFLICT (device_hash) DO UPDATE
       SET station_id = EXCLUDED.station_id,
           provider = EXCLUDED.provider,
           status = CASE WHEN c.station_id = EXCLUDED.station_id THEN c.status ELSE 'pending' END,
           updated_at = CASE WHEN c.station_id = EXCLUDED.station_id THEN c.updated_at ELSE now() END
     WHERE c.station_id = EXCLUDED.station_id
        OR (c.status = 'pending' AND c.updated_at < now() - interval '${CLAIM_PENDING_TTL}')
        OR (c.status = 'accepted' AND c.updated_at < now() - interval '${CLAIM_ACCEPTED_TTL}'
            AND EXISTS (SELECT 1 FROM weather_stations w WHERE w.station_id = c.station_id)
            AND NOT EXISTS (SELECT 1 FROM website_station_chain_registrations r
                             WHERE r.station_id = c.station_id AND r.status = 'on_chain'))
     RETURNING station_id`;

/** The registrar holds the request: the claim stays. */
export const ACCEPT_CLAIM_SQL = `UPDATE website_station_device_claims
        SET status = 'accepted', updated_at = now()
      WHERE device_hash = $1 AND station_id = $2`;

/** The registrar refused or could not be reached: free the device again (a pending claim only). */
export const RELEASE_CLAIM_SQL = `DELETE FROM website_station_device_claims
      WHERE device_hash = $1 AND station_id = $2 AND status = 'pending'`;

/** Registrar answers that mean the request already exists there: the claim stays. */
const KEEP_CLAIM_CODES = new Set(['ALREADY_REQUESTED', 'STATION_ALREADY_REGISTERED']);

/**
 * Another station (however it was registered, the manual batch included) with
 * the same provider and device that the chain sync has seen on chain. $1 this
 * station, $2 provider, $3 canonical device id.
 */
export const DEVICE_ON_CHAIN_ELSEWHERE_SQL = `SELECT 1
       FROM weather_stations w
       JOIN website_station_chain_registrations r ON r.station_id = w.station_id
      WHERE w.station_id <> $1
        AND lower(btrim(COALESCE(w.metadata->>'provider', 'ambient'))) = $2
        AND regexp_replace(lower(COALESCE(w.metadata->>'mac', '')), '[^0-9a-z]', '', 'g') = $3
        AND r.status = 'on_chain'
      LIMIT 1`;

/** The nine row fields the registrar service and core4 `registrar-sign --web` take. */
export interface RegistrarWebRow {
  station_id: string;
  owner_address: string;
  owner_pubkey: string;
  owner_signature: string;
  latitude: number;
  longitude: number;
  hardware_model: typeof WEBSITE_EXPORT_HARDWARE_MODEL;
  provenance_class: 'real';
  data_quality_tier: typeof WEBSITE_EXPORT_DATA_QUALITY_TIER;
}

/** Codes the registrar service may answer with that the owner may see. */
export const REGISTRAR_CODES = new Set([
  'REGISTRAR_STOPPED', 'REGISTRAR_UNAVAILABLE', 'REGISTRAR_CHAIN_UNAVAILABLE', 'REGISTRAR_WRONG_CHAIN',
  'REGISTRAR_WEB_DISABLED', 'REGISTRAR_WEB_NOT_ACTIVE', 'REGISTRAR_FORMAT_UNSUPPORTED', 'REGISTRATION_REFUSED',
  'STATION_ALREADY_REGISTERED', 'STATION_NOT_NEW', 'REGISTRAR_CEILING', 'REGISTRAR_OWNER_LIMIT',
  'ALREADY_REQUESTED', 'DUPLICATE_DEVICE', 'DAILY_TOTAL', 'DAILY_PER_IP', 'DAILY_PER_CELL', 'DAILY_PER_OWNER',
  'NOT_REQUESTED',
]);

/** Fixed wording per code; upstream messages are never relayed. */
export const MESSAGES: Record<string, string> = {
  AUTO_REGISTRATION_OFF: 'Automatic registration is not switched on; your station waits for the next batch',
  NOT_READY: 'This station is not waiting for registration with a stored proof, a position and an active connection',
  PROVIDER_NOT_SUPPORTED: 'Automatic registration does not support this station brand yet; it waits for the next batch',
  CREDENTIALS_INCOMPLETE: 'Your station needs to be connected again before it can be registered',
  DEVICE_NOT_ON_ACCOUNT: 'Your brand account does not list this station\'s device',
  NOT_REPORTING: 'Your station has not reported in the last 24 hours',
  PROVIDER_UNREACHABLE: 'Your station brand could not be reached; try later',
  DUPLICATE_DEVICE: 'This device is already registered with another station',
  CLIENT_ADDRESS_UNKNOWN: 'Your network address could not be read',
  REGISTRAR_STOPPED: 'Registration is paused; try later',
  REGISTRAR_WEB_DISABLED: 'Automatic registration is not open yet; your station waits for the next batch',
  REGISTRAR_WEB_NOT_ACTIVE: 'Automatic registration is not open on this chain yet; your station waits for the next batch',
  REGISTRATION_REFUSED: 'This station cannot be registered automatically',
  STATION_ALREADY_REGISTERED: 'This station is already on chain',
  STATION_NOT_NEW: 'This station has owner history; it cannot be registered automatically',
  REGISTRAR_CEILING: 'The testnet website station ceiling is reached for now',
  REGISTRAR_OWNER_LIMIT: 'This wallet already has the most website stations allowed',
  ALREADY_REQUESTED: 'This station was already requested',
  DAILY_TOTAL: 'Today\'s registrations are used up; try later',
  DAILY_PER_IP: 'Too many requests from your network today; try later',
  DAILY_PER_CELL: 'Too many requests from this area today; try later',
  DAILY_PER_OWNER: 'Too many requests from this wallet today; try later',
  NOT_REQUESTED: 'No automatic registration was requested for this station',
};

function fail(status: number, code: string, extra: Record<string, unknown> = {}): ServiceResult {
  return {
    status,
    body: { success: false, error: { code, message: MESSAGES[code] ?? 'Automatic registration temporarily unavailable', ...extra } },
  };
}

export interface RegistrarResponse {
  status: number;
  retryAfter: string | null;
  body: unknown;
}

/** POSTs or GETs the registrar service. Injected so tests never open a socket. */
export type RegistrarTransport = (request: {
  method: 'GET' | 'POST';
  url: URL;
  headers: Record<string, string>;
  body?: string;
}) => Promise<RegistrarResponse>;

export interface AutoRegistrationDeps {
  pool: ChainRegistrationPool;
  config: AutoRegistrationConfig;
  verifiers: OwnershipVerifiers;
  transport: RegistrarTransport;
}

function owner(walletAddress: unknown): string | null {
  if (typeof walletAddress !== 'string') return null;
  const normalized = walletAddress.trim().toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(normalized) ? normalized : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function rowOf(r: Record<string, any>): WebsiteExportRow & { provider: string } {
  return {
    stationId: r.station_id,
    ownerAddress: r.owner_address,
    ownerPubkey: r.owner_pubkey,
    ownershipSignature: r.ownership_signature,
    stationOwnerAddress: r.station_owner_address,
    isActive: r.is_active === true,
    latitude: r.latitude === null || r.latitude === undefined ? null : Number(r.latitude),
    longitude: r.longitude === null || r.longitude === undefined ? null : Number(r.longitude),
    mac: text(r.mac),
    provider: String(r.provider ?? ''),
    credentials: text(r.encrypted_api_key) && text(r.key_iv) && text(r.key_tag)
      ? {
        encryptedApiKey: r.encrypted_api_key, keyIv: r.key_iv, keyTag: r.key_tag,
        encryptedAppKey: text(r.encrypted_app_key), appIv: text(r.app_iv), appTag: text(r.app_tag),
      }
      : null,
  } as WebsiteExportRow & { provider: string };
}

/** The exact body the service authenticates: JSON with a fixed key order. */
export function registrarWebBody(row: RegistrarWebRow, device: string): string {
  return JSON.stringify({
    row: {
      station_id: row.station_id,
      owner_address: row.owner_address,
      owner_pubkey: row.owner_pubkey,
      owner_signature: row.owner_signature,
      latitude: row.latitude,
      longitude: row.longitude,
      hardware_model: row.hardware_model,
      provenance_class: row.provenance_class,
      data_quality_tier: row.data_quality_tier,
    },
    device_hash: device,
  });
}

export function registrarWebSignature(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

function retrySeconds(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const n = Number(value);
  return n > 0 && n <= 30 * 24 * 3600 ? n : undefined;
}

function statusOf(data: unknown, stationId: string): Record<string, unknown> | null {
  const d = data as Record<string, unknown> | null;
  if (!d || d.stationId !== stationId || typeof d.status !== 'string'
    || !['held', 'submitted', 'registered', 'refused', 'needs_review'].includes(d.status)) return null;
  const out: Record<string, unknown> = { stationId, status: d.status };
  if (typeof d.releaseAt === 'string' && Number.isFinite(Date.parse(d.releaseAt))) out.releaseAt = d.releaseAt;
  if (typeof d.transactionId === 'string' && /^[0-9a-f]{64}$/.test(d.transactionId)) out.transactionId = d.transactionId;
  if (typeof d.code === 'string' && /^[A-Z_]{1,40}$/.test(d.code)) out.code = d.code;
  return out;
}

function relay(response: RegistrarResponse): ServiceResult {
  const code = (response.body as { error?: { code?: unknown } } | null)?.error?.code;
  const known = typeof code === 'string' && REGISTRAR_CODES.has(code) ? code : 'REGISTRAR_UNAVAILABLE';
  const status = [400, 404, 409, 422, 429].includes(response.status) ? response.status : 503;
  const retry = retrySeconds(response.retryAfter);
  return fail(status, known, retry ? { retryAfterSeconds: retry } : {});
}

/**
 * Ask for this station to be registered automatically. `clientIp` is the
 * visitor's address as Express resolved it; it is sent to the registrar, which
 * keeps only a salted hash of it.
 */
export async function requestAutoRegistration(
  deps: AutoRegistrationDeps,
  walletAddress: unknown,
  stationId: string,
  clientIp: string | null,
): Promise<ServiceResult> {
  const caller = owner(walletAddress);
  if (!caller) return fail(401, 'UNAUTHORIZED');
  if (!NEUTRAL_STATION_ID_RE.test(stationId) || isReservedMobileStationId(stationId)) return fail(409, 'NOT_READY');
  const ip = typeof clientIp === 'string' ? clientIp.replace(/^::ffff:/, '') : '';
  if (!isIP(ip)) return fail(400, 'CLIENT_ADDRESS_UNKNOWN');

  const found = await deps.pool.query(SELECT_AUTO_CANDIDATE_SQL, [stationId, caller]);
  const raw = found.rows?.[0];
  if (!raw) return fail(409, 'NOT_READY');
  const row = rowOf(raw);
  // The proof must still be the caller's own key (it was checked when stored).
  if (typeof row.ownerPubkey !== 'string' || ownerAddressFromPubkey(row.ownerPubkey) !== caller) return fail(409, 'NOT_READY');

  // 2. The brand says the device is on the owner's account and reporting.
  const check = deps.verifiers.get(row.provider);
  if (!check) return fail(409, 'PROVIDER_NOT_SUPPORTED');
  if (!hasProviderCredentials(row)) return fail(409, 'CREDENTIALS_INCOMPLETE');
  let seen: ProviderCheck;
  try {
    seen = await check(row);
  } catch {
    seen = { kind: 'unreachable' };
  }
  if (seen.kind === 'no_device') return fail(409, 'DEVICE_NOT_ON_ACCOUNT');
  if (seen.kind === 'stale') return fail(409, 'NOT_REPORTING');
  if (seen.kind !== 'fresh') return fail(503, 'PROVIDER_UNREACHABLE');

  const device = canonicalDeviceId(row.mac);
  if (!device) return fail(409, 'CREDENTIALS_INCOMPLETE');
  const hash = deviceHash(deps.config.deviceSalt, row.provider, device);

  // The row first: the export's own builder re-verifies the proof and puts the
  // position on the grid. Nothing is reserved for a row that cannot be sent.
  const { artifact } = buildWebsiteExportArtifact([row], {
    chainId: deps.config.chain.chainId,
    networkId: deps.config.chain.networkId,
    batchId: 'auto',
  });
  const s = artifact.stations[0];
  if (!s) return fail(409, 'NOT_READY');
  const body = registrarWebBody({
    station_id: s.station_id,
    owner_address: s.owner_address,
    owner_pubkey: s.owner_pubkey,
    owner_signature: s.owner_signature,
    latitude: s.latitude,
    longitude: s.longitude,
    hardware_model: s.hardware_model,
    provenance_class: s.provenance_class,
    data_quality_tier: s.data_quality_tier,
  }, hash);

  // 3. The device is new: never claimed by another station, not on chain elsewhere.
  const elsewhere = await deps.pool.query(DEVICE_ON_CHAIN_ELSEWHERE_SQL, [stationId, row.provider, device]);
  if ((elsewhere.rows ?? []).length > 0) return fail(409, 'DUPLICATE_DEVICE');
  const claimed = await deps.pool.query(CLAIM_DEVICE_SQL, [hash, stationId, row.provider]);
  if ((claimed.rows ?? []).length !== 1) return fail(409, 'DUPLICATE_DEVICE');
  const release = async () => {
    // Best effort: a release that fails leaves a pending claim, which expires.
    await deps.pool.query(RELEASE_CLAIM_SQL, [hash, stationId]).catch(() => undefined);
  };

  let response: RegistrarResponse;
  try {
    response = await deps.transport({
      method: 'POST',
      url: new URL('/station-registrar/web-requests', deps.config.registrarUrl),
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': ip,
        'x-registrar-web-signature': registrarWebSignature(deps.config.sharedSecret, body),
      },
      body,
    });
  } catch {
    await release();
    return fail(503, 'REGISTRAR_UNAVAILABLE');
  }
  if (response.status !== 202) {
    const result = relay(response);
    const code = (result.body as { error?: { code?: string } }).error?.code ?? '';
    if (KEEP_CLAIM_CODES.has(code)) await deps.pool.query(ACCEPT_CLAIM_SQL, [hash, stationId]);
    else await release();
    return result;
  }
  const data = statusOf((response.body as { data?: unknown } | null)?.data, stationId);
  if (!data || data.status !== 'held') {
    // An unreadable acceptance: the registrar may hold it. Keep the claim
    // pending; it expires if nothing comes of it.
    return fail(503, 'REGISTRAR_UNAVAILABLE');
  }
  await deps.pool.query(ACCEPT_CLAIM_SQL, [hash, stationId]);
  return { status: 202, body: { success: true, autoRegistration: data } };
}

/** The owner's own read of the automatic request. Same 404 for unknown and not-yours. */
export const OWNED_WEBSITE_STATION_SQL = `SELECT station_id FROM weather_stations
      WHERE station_id = $1 AND lower(owner_address) = $2 LIMIT 1`;

export async function readAutoRegistrationStatus(
  deps: Pick<AutoRegistrationDeps, 'pool' | 'config' | 'transport'>,
  walletAddress: unknown,
  stationId: string,
): Promise<ServiceResult> {
  const caller = owner(walletAddress);
  if (!caller) return fail(401, 'UNAUTHORIZED');
  if (!NEUTRAL_STATION_ID_RE.test(stationId)) return { status: 404, body: { success: false, error: { code: 'NOT_FOUND', message: 'Station not found' } } };
  const found = await deps.pool.query(OWNED_WEBSITE_STATION_SQL, [stationId, caller]);
  if (!found.rows?.[0]) return { status: 404, body: { success: false, error: { code: 'NOT_FOUND', message: 'Station not found' } } };
  let response: RegistrarResponse;
  try {
    response = await deps.transport({
      method: 'GET',
      url: new URL(`/station-registrar/requests/${stationId}`, deps.config.registrarUrl),
      headers: {},
    });
  } catch {
    return fail(503, 'REGISTRAR_UNAVAILABLE');
  }
  if (response.status !== 200) return relay(response);
  const data = statusOf((response.body as { data?: unknown } | null)?.data, stationId);
  if (!data) return fail(503, 'REGISTRAR_UNAVAILABLE');
  return { status: 200, body: { success: true, autoRegistration: data } };
}

/** A fetch-based transport: no redirects, 90 s, an answer over 16 KiB is refused. */
export function fetchRegistrarTransport(
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  timeoutMs = 90_000,
): RegistrarTransport {
  return async ({ method, url, headers, body }) => {
    const res = await fetchImpl(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    const raw = Buffer.from(await res.arrayBuffer());
    if (raw.length > 16 * 1024) throw new Error('oversized registrar answer');
    let parsed: unknown = null;
    try {
      parsed = raw.length ? JSON.parse(raw.toString('utf8')) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, retryAfter: res.headers.get('retry-after'), body: parsed };
  };
}
