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
 *     A claim is a fenced reservation: each attempt writes its own random
 *     `attempt` id, and only that attempt may accept or release it. While a
 *     claim is `pending` (the registrar is being asked) a second attempt for
 *     the same device is refused (REQUEST_IN_PROGRESS), so at most one is in
 *     flight. A definitive registrar refusal releases the claim; an UNKNOWN
 *     outcome (no answer, a 5xx without a known code, an unreadable
 *     acceptance) keeps it pending, because the registrar may hold the
 *     request. A pending claim older than CLAIM_PENDING_TTL, or an accepted
 *     claim whose station still exists but is not on chain after
 *     CLAIM_ACCEPTED_TTL, is taken over only after the registrar confirms it
 *     has no live request for the holder; if it has one, the claim is marked
 *     accepted instead. Every write that acts on an expired claim checks the
 *     status and expiry again, so a claim its holder accepted meanwhile is
 *     left alone. A station holds at most one claim: if its device changed,
 *     the new device is claimed only once the earlier claim is resolved, so
 *     the registrar's status for the station is about that one claim.
 *     An accepted claim of a DELETED station never expires.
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
import { createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { isReservedMobileStationId } from '../../shared/mobile-station-messages.js';
import { theNetwork } from '../utils/public-network.js';
import {
  CLAIMED_DEVICE_ELSEWHERE_SQL, deviceClaimHashes, deviceHash, legacyOnChainMacMatchSql, macHexSql, storedMacHex,
  validDeviceHashSalt,
} from '../utils/device-mac.js';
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
  if (sharedSecret.length < 32 || !validDeviceHashSalt(deviceSalt)) return null;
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
 * The device id of a station: its stored MAC as 12 hex digits (the one
 * canonicalizer the registration and the export use), or '' when the stored
 * value is not a MAC. Two spellings of one device never give two ids.
 */
export function canonicalDeviceId(value: unknown): string {
  return storedMacHex(value) ?? '';
}

/** Salted hash of one device. The raw device id never leaves the backend. */
export { deviceHash };

/**
 * The station's stored MAC, read after its device is reserved. FOR UPDATE
 * waits for a registration transaction that has the row locked (it locks the
 * row in a statement of its own before it reads the claims), so this sees any
 * device change that could have missed the new claim. $1 station.
 */
export const STATION_DEVICE_RECHECK_SQL = `SELECT w.metadata->>'mac' AS mac
       FROM weather_stations w WHERE w.station_id = $1 FOR UPDATE OF w`;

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

/** A pending claim older than this was left by an attempt that never finished (the registrar call times out at 90 s). */
export const CLAIM_PENDING_TTL = '10 minutes';
/** An accepted claim whose station is not on chain this long after acceptance has failed. */
export const CLAIM_ACCEPTED_TTL = '7 days';

const PENDING_EXPIRED = `(c.status = 'pending' AND c.updated_at < now() - interval '${CLAIM_PENDING_TTL}')`;
const ACCEPTED_EXPIRED = `(c.status = 'accepted' AND c.updated_at < now() - interval '${CLAIM_ACCEPTED_TTL}'
              AND EXISTS (SELECT 1 FROM weather_stations w WHERE w.station_id = c.station_id)
              AND NOT EXISTS (SELECT 1 FROM website_station_chain_registrations r
                               WHERE r.station_id = c.station_id AND r.status = 'on_chain'))`;
/** Re-checked inside every write that acts on an expired claim, so a claim refreshed meanwhile is left alone. */
const STILL_EXPIRED = `(${PENDING_EXPIRED} OR ${ACCEPTED_EXPIRED})`;

/** The claim on a device, if any, with whether it may be taken over. $1 device hash. */
export const SELECT_CLAIM_SQL = `SELECT c.station_id, c.status, c.attempt,
            ${PENDING_EXPIRED} AS pending_expired,
            ${ACCEPTED_EXPIRED} AS accepted_expired
       FROM website_station_device_claims c
      WHERE c.device_hash = $1`;

/**
 * The station's claim on a DIFFERENT device, if any (one claim per station: a
 * station whose device changed waits until its earlier request is resolved).
 * $1 station, $2 this device hash.
 */
export const SELECT_STATION_OTHER_CLAIM_SQL = `SELECT c.device_hash, c.status, c.attempt,
            ${PENDING_EXPIRED} AS pending_expired,
            ${ACCEPTED_EXPIRED} AS accepted_expired
       FROM website_station_device_claims c
      WHERE c.station_id = $1 AND c.device_hash <> $2`;

/** Drop the station's expired claim on its earlier device. Fenced on attempt and status, expiry re-checked. */
export const DROP_EXPIRED_CLAIM_SQL = `DELETE FROM website_station_device_claims c
      WHERE c.device_hash = $1 AND c.attempt = $2 AND c.status = $3 AND ${STILL_EXPIRED}
      RETURNING c.device_hash`;

/**
 * A new claim. No row back: someone else claimed the device, or the station
 * holds a claim, first. $1 hash, $2 station, $3 provider, $4 attempt.
 */
export const INSERT_CLAIM_SQL = `INSERT INTO website_station_device_claims (device_hash, station_id, provider, status, attempt)
     VALUES ($1, $2, $3, 'pending', $4)
     ON CONFLICT DO NOTHING
     RETURNING attempt`;

/**
 * Take over an expired claim. Fenced on the attempt AND the status that were
 * read, and the expiry is checked again here: a claim its own attempt accepted
 * or refreshed after the read is not expired any more and is left alone.
 * $5 = the attempt read, $6 = the status read.
 */
export const TAKE_OVER_CLAIM_SQL = `UPDATE website_station_device_claims c
        SET station_id = $2, provider = $3, status = 'pending', attempt = $4, updated_at = now()
      WHERE c.device_hash = $1 AND c.attempt = $5 AND c.status = $6 AND ${STILL_EXPIRED}
      RETURNING c.attempt`;

/** The registrar holds the request: the claim becomes durable. Fenced on the attempt. */
export const ACCEPT_CLAIM_SQL = `UPDATE website_station_device_claims
        SET status = 'accepted', updated_at = now()
      WHERE device_hash = $1 AND attempt = $2
      RETURNING attempt`;

/** A definitive refusal: free the device again. Fenced on the attempt, pending only. */
export const RELEASE_CLAIM_SQL = `DELETE FROM website_station_device_claims
      WHERE device_hash = $1 AND attempt = $2 AND status = 'pending'`;

/** The station's pending claim, read BEFORE the status request is sent. $1 station. */
export const SELECT_STATION_PENDING_CLAIM_SQL = `SELECT device_hash, attempt
       FROM website_station_device_claims
      WHERE station_id = $1 AND status = 'pending'`;

/**
 * The status read saw the registrar holding this station's request. Fenced on
 * the claim read before the request went out (station, device and attempt):
 * every new or taken-over claim gets a fresh attempt, so a delayed answer can
 * never accept a claim reserved after it was asked. $1 station, $2 device
 * hash, $3 attempt.
 */
export const ACCEPT_STATION_CLAIMS_SQL = `UPDATE website_station_device_claims
        SET status = 'accepted', updated_at = now()
      WHERE station_id = $1 AND device_hash = $2 AND attempt = $3 AND status = 'pending'
      RETURNING device_hash`;

/** 503 codes the registrar answers before it stores anything: a definitive refusal. */
const DEFINITIVE_503_CODES = new Set([
  'REGISTRAR_STOPPED', 'REGISTRAR_WEB_DISABLED', 'REGISTRAR_UNAVAILABLE', 'REGISTRAR_CHAIN_UNAVAILABLE',
  'REGISTRAR_WRONG_CHAIN', 'REGISTRAR_WEB_NOT_ACTIVE', 'REGISTRAR_FORMAT_UNSUPPORTED',
]);
/** Registrar request states that mean it holds (or held and sent) the request. */
const LIVE_STATUSES = new Set(['held', 'submitted', 'registered', 'needs_review']);

/**
 * Another station (however it was registered, the manual batch included, and
 * under any provider: one physical device is one station) with the same device
 * that the chain sync has seen on chain. A malformed legacy value matches the
 * device it matched before MACs were checked (see legacyOnChainMacMatchSql).
 * $1 this station, $2 canonical device id.
 */
export const DEVICE_ON_CHAIN_ELSEWHERE_SQL = `SELECT 1
       FROM weather_stations w
       JOIN website_station_chain_registrations r ON r.station_id = w.station_id
      WHERE w.station_id <> $1
        AND (${macHexSql("w.metadata->>'mac'")} = $2 OR ${legacyOnChainMacMatchSql('w.metadata', '$2')})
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
  'NOT_REQUESTED', 'REQUEST_IN_PROGRESS',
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
  get REGISTRAR_CEILING() { return theNetwork('website station ceiling is reached for now'); },
  REGISTRAR_OWNER_LIMIT: 'This wallet already has the most website stations allowed',
  ALREADY_REQUESTED: 'This station was already requested',
  DAILY_TOTAL: 'Today\'s registrations are used up; try later',
  DAILY_PER_IP: 'Too many requests from your network today; try later',
  DAILY_PER_CELL: 'Too many requests from this area today; try later',
  DAILY_PER_OWNER: 'Too many requests from this wallet today; try later',
  NOT_REQUESTED: 'No automatic registration was requested for this station',
  REQUEST_IN_PROGRESS: 'A registration request for this device is already in progress; try again in a few minutes',
  DEVICE_CHANGED: 'This station\'s device changed while it was being checked; try again',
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

/** Does the registrar hold a live request for `stationId`? null = it could not be asked. */
async function registrarHolds(
  deps: Pick<AutoRegistrationDeps, 'config' | 'transport'>,
  stationId: string,
): Promise<boolean | null> {
  let response: RegistrarResponse;
  try {
    response = await deps.transport({
      method: 'GET',
      url: new URL(`/station-registrar/requests/${stationId}`, deps.config.registrarUrl),
      headers: {},
    });
  } catch {
    return null;
  }
  // Only the registrar's own "no request for this station" answer means it holds
  // nothing; any other 404 (an empty body, a proxy's or another route's) is not
  // an answer and is treated as unknown.
  if (response.status === 404) {
    const code = (response.body as { error?: { code?: unknown } } | null)?.error?.code;
    return code === 'NOT_REQUESTED' ? false : null;
  }
  if (response.status !== 200) return null;
  const data = statusOf((response.body as { data?: unknown } | null)?.data, stationId);
  if (!data) return null;
  return LIVE_STATUSES.has(String(data.status));
}

type Reservation = { attempt: string | null } | { result: ServiceResult };

/**
 * Reserve `hash` for `stationId` (see the module comment). `attempt` is this
 * attempt's fence, or null when the station already holds an accepted claim.
 */
async function reserveDevice(
  deps: AutoRegistrationDeps,
  hash: string,
  stationId: string,
  provider: string,
): Promise<Reservation> {
  try {
    return await reserveDeviceOnce(deps, hash, stationId, provider);
  } catch (error) {
    // A unique index refused the write: another attempt won a race for this
    // device or this station.
    if ((error as { code?: unknown } | null)?.code === '23505') return { result: fail(409, 'REQUEST_IN_PROGRESS') };
    throw error;
  }
}

async function reserveDeviceOnce(
  deps: AutoRegistrationDeps,
  hash: string,
  stationId: string,
  provider: string,
): Promise<Reservation> {
  // One claim per station. A claim on the station's earlier device stays until
  // that request is resolved; the registrar's answer about the station is about
  // the request sent under that claim, never about this device.
  const earlier = (await deps.pool.query(SELECT_STATION_OTHER_CLAIM_SQL, [stationId, hash])).rows?.[0];
  if (earlier) {
    if (earlier.pending_expired !== true && earlier.accepted_expired !== true) {
      return { result: fail(409, 'REQUEST_IN_PROGRESS') };
    }
    const holds = await registrarHolds(deps, stationId);
    if (holds === null) return { result: fail(503, 'REGISTRAR_UNAVAILABLE') };
    if (holds) {
      await deps.pool.query(ACCEPT_CLAIM_SQL, [earlier.device_hash, earlier.attempt]);
      return { result: fail(409, 'ALREADY_REQUESTED') };
    }
    const dropped = await deps.pool.query(DROP_EXPIRED_CLAIM_SQL, [earlier.device_hash, earlier.attempt, earlier.status]);
    if ((dropped.rows ?? []).length !== 1) return { result: fail(409, 'REQUEST_IN_PROGRESS') };
  }

  const attempt = randomBytes(16).toString('hex');
  for (let round = 0; round < 2; round += 1) {
    const current = (await deps.pool.query(SELECT_CLAIM_SQL, [hash])).rows?.[0];
    if (!current) {
      const inserted = await deps.pool.query(INSERT_CLAIM_SQL, [hash, stationId, provider, attempt]);
      if ((inserted.rows ?? []).length === 1) return { attempt };
      continue; // Another attempt inserted first: read what it holds.
    }
    const mine = current.station_id === stationId;
    // This station's accepted claim, not expired: kept as it is. An EXPIRED one
    // goes through the expiry path below like any other: refreshed only when
    // the registrar confirms it still holds the request, otherwise taken over
    // under a new attempt, so a definitive refusal releases it and a
    // concurrent stale-claim recovery (fenced on the old attempt) leaves it.
    if (mine && current.status === 'accepted' && current.accepted_expired !== true) return { attempt: null };
    if (current.pending_expired !== true && current.accepted_expired !== true) {
      return { result: fail(409, mine ? 'REQUEST_IN_PROGRESS' : 'DUPLICATE_DEVICE') };
    }
    // Expired: only take it after the registrar says it holds nothing for the holder.
    const holds = await registrarHolds(deps, current.station_id);
    if (holds === null) return { result: fail(503, 'REGISTRAR_UNAVAILABLE') };
    if (holds) {
      const accepted = await deps.pool.query(ACCEPT_CLAIM_SQL, [hash, current.attempt]);
      if ((accepted.rows ?? []).length !== 1) continue; // Changed meanwhile: read it again.
      return mine ? { attempt: null } : { result: fail(409, 'DUPLICATE_DEVICE') };
    }
    const taken = await deps.pool.query(TAKE_OVER_CLAIM_SQL, [hash, stationId, provider, attempt, current.attempt, current.status]);
    if ((taken.rows ?? []).length === 1) return { attempt };
    return { result: fail(409, 'REQUEST_IN_PROGRESS') };
  }
  return { result: fail(409, 'REQUEST_IN_PROGRESS') };
}

/**
 * Ask for this station to be registered automatically. `clientIp` is the
 * visitor's address as Express resolved it; it is sent to the registrar, which
 * keeps only a salted hash of it.
 */
/**
 * One station's claim work, serialized: an automatic registration (from its
 * claim check to the registrar's answer) and a stale-claim recovery (from its
 * read to its delete) never interleave for the same station. A
 * TRANSACTION-scoped advisory lock, held by an otherwise idle transaction on a
 * reserved connection: it ends with that transaction's COMMIT or ROLLBACK, or
 * with the connection, so it can never outlive the work. The work's own
 * queries run on the pool as before (each autocommitted), so a claim is
 * visible to everyone the moment it is written. $1 the lock key.
 */
export const STATION_CLAIM_TRY_LOCK_SQL = `SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked`;
export const STATION_CLAIM_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`;
/** How long a recovery waits for a registration of the same station before answering `busy`. */
export const RECOVERY_LOCK_TIMEOUT = '3s';
export const RECOVERY_LOCK_TIMEOUT_SQL = `SET LOCAL lock_timeout = '${RECOVERY_LOCK_TIMEOUT}'`;
export const stationClaimLockKey = (stationId: string): string => `website-station-claim:${stationId}`;

interface LockClient {
  query: (sql: string, params?: unknown[]) => Promise<{ rows?: any[] } | unknown>;
  release: (error?: Error) => void;
}

const LOCK_NOT_AVAILABLE = '55P03';

/**
 * Each lock holder keeps one reserved connection for its lock and borrows
 * pool connections for its work, so the number of holders at once is capped
 * strictly below the pool size (DB_POOL_SIZE, default 20): a quarter of it, at
 * least 1, unless STATION_CLAIM_LOCK_MAX_HOLDERS sets it (1..100). The cap is
 * never more than poolSize - 1; a larger setting is ignored (logged once).
 * With a pool under 2 the cap is 0: every operation is answered busy and none
 * reserves a connection. When the cap is reached an operation is answered busy
 * at once and never waits, so lock holders can never fill the pool.
 */
let warnedOversizedCap = false;
export function stationClaimLockMaxHolders(env: Env = process.env): number {
  const parsedPool = Number.parseInt(env.DB_POOL_SIZE || '20', 10);
  const poolSize = Number.isFinite(parsedPool) && parsedPool > 0 ? parsedPool : 20;
  const ceiling = Math.max(0, poolSize - 1);
  const fallback = Math.min(ceiling, Math.max(1, Math.floor(poolSize / 4)));
  const set = Number(env.STATION_CLAIM_LOCK_MAX_HOLDERS);
  if (Number.isInteger(set) && set >= 1 && set <= 100) {
    if (set <= ceiling) return set;
    if (!warnedOversizedCap) {
      warnedOversizedCap = true;
      console.warn('[station-claim-lock] STATION_CLAIM_LOCK_MAX_HOLDERS is not below DB_POOL_SIZE; ignored');
    }
  }
  return fallback;
}
let lockHolders = 0;
/** How many station claim locks this process holds now (read-only). */
export const stationClaimLockHolders = (): number => lockHolders;

/**
 * Run `work` holding the station's claim lock, or return `busy()` without
 * running it when another holder has the lock: at once (`wait: false`) or
 * after RECOVERY_LOCK_TIMEOUT (`wait: true`). Nothing waits without a bound.
 */
export async function withStationClaimLock<T>(
  pool: ChainRegistrationPool,
  stationId: string,
  options: { wait: boolean },
  work: () => Promise<T>,
  busy: () => T,
): Promise<T> {
  const connect = (pool as { connect?: () => Promise<LockClient> }).connect;
  // Without a dedicated connection the lock cannot be held: refuse (fail closed).
  if (typeof connect !== 'function') throw new Error('station claim lock needs a pool with connect()');
  // Counted before a connection is reserved; never waits.
  if (lockHolders >= stationClaimLockMaxHolders()) return busy();
  lockHolders += 1;
  let client: LockClient;
  try {
    client = await connect.call(pool);
  } catch (error) {
    lockHolders -= 1;
    throw error;
  }
  const key = stationClaimLockKey(stationId);
  let open = false;
  try {
    await client.query('BEGIN');
    open = true;
    if (options.wait) {
      await client.query(RECOVERY_LOCK_TIMEOUT_SQL);
      try {
        await client.query(STATION_CLAIM_LOCK_SQL, [key]);
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === LOCK_NOT_AVAILABLE) return busy();
        throw error;
      }
    } else {
      const tried = await client.query(STATION_CLAIM_TRY_LOCK_SQL, [key]) as { rows?: Array<{ locked?: unknown }> };
      if (tried.rows?.[0]?.locked !== true) return busy();
    }
    return await work();
  } finally {
    // Ending the transaction ends the lock; if even that fails, the
    // connection is broken and the lock went with it.
    if (open) await client.query('ROLLBACK').catch(() => undefined);
    client.release();
    lockHolders -= 1;
  }
}

export async function requestAutoRegistration(
  deps: AutoRegistrationDeps,
  walletAddress: unknown,
  stationId: string,
  clientIp: string | null,
): Promise<ServiceResult> {
  const caller = owner(walletAddress);
  if (!caller) return fail(401, 'UNAUTHORIZED');
  if (!NEUTRAL_STATION_ID_RE.test(stationId) || isReservedMobileStationId(stationId)) return fail(409, 'NOT_READY');
  // Ownership first: nobody learns whether another wallet's station is busy.
  const found = await deps.pool.query(SELECT_AUTO_CANDIDATE_SQL, [stationId, caller]);
  if (!found.rows?.[0]) return fail(409, 'NOT_READY');
  // A second request for the station while one is under way is not queued behind it.
  return withStationClaimLock(deps.pool, stationId, { wait: false },
    () => requestAutoRegistrationLocked(deps, walletAddress, stationId, clientIp),
    () => fail(409, 'REQUEST_IN_PROGRESS'));
}

async function requestAutoRegistrationLocked(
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
  const elsewhere = await deps.pool.query(DEVICE_ON_CHAIN_ELSEWHERE_SQL, [stationId, device]);
  if ((elsewhere.rows ?? []).length > 0) return fail(409, 'DUPLICATE_DEVICE');
  const reservation = await reserveDevice(deps, hash, stationId, row.provider);
  if ('result' in reservation) return reservation.result;
  const attempt = reservation.attempt;
  const release = async () => {
    // Fenced and best effort: a release that fails leaves a pending claim, which expires.
    if (attempt) await deps.pool.query(RELEASE_CLAIM_SQL, [hash, attempt]).catch(() => undefined);
  };
  // The device was read before the provider check. A device change that
  // committed since then (or is committing now: the read waits for it) means
  // the claim is on a device the station no longer has: give it back.
  let current: unknown;
  try {
    current = (await deps.pool.query(STATION_DEVICE_RECHECK_SQL, [stationId])).rows?.[0]?.mac;
  } catch (error) {
    await release();
    throw error;
  }
  if (canonicalDeviceId(current) !== device) {
    await release();
    return fail(409, 'DEVICE_CHANGED');
  }
  // The claim key includes the provider, so the same device under another
  // provider is a different row. Checked after this claim is written: of two
  // stations claiming one device under two providers at once, the later check
  // always sees the earlier claim, so at most one goes on.
  let otherClaim: unknown[];
  try {
    otherClaim = (await deps.pool.query(CLAIMED_DEVICE_ELSEWHERE_SQL,
      [deviceClaimHashes(deps.config.deviceSalt, device, row.provider), stationId])).rows ?? [];
  } catch (error) {
    await release();
    throw error;
  }
  if (otherClaim.length > 0) {
    await release();
    return fail(409, 'DUPLICATE_DEVICE');
  }
  // true only when this attempt's claim is (now) accepted.
  const accept = async (): Promise<boolean> => {
    if (!attempt) return true;
    return ((await deps.pool.query(ACCEPT_CLAIM_SQL, [hash, attempt])).rows ?? []).length === 1;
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
    // Unknown outcome: the registrar may have stored it. The claim stays pending.
    return fail(503, 'REGISTRAR_UNAVAILABLE');
  }
  if (response.status !== 202) {
    const result = relay(response);
    const raw = (response.body as { error?: { code?: unknown } } | null)?.error?.code;
    const code = typeof raw === 'string' ? raw : '';
    // A 4xx stored nothing for THIS request. That includes ALREADY_REQUESTED and
    // STATION_ALREADY_REGISTERED: they describe an earlier record under the
    // station id (perhaps a refused one, for another device), not this attempt,
    // so they never make this claim durable. A live earlier request is
    // reconciled by the status read, fenced on the claim it was sent under.
    if (response.status < 500 || (response.status === 503 && DEFINITIVE_503_CODES.has(code))) await release();
    // Anything else is an unknown outcome: the claim stays pending.
    return result;
  }
  const data = statusOf((response.body as { data?: unknown } | null)?.data, stationId);
  if (!data || data.status !== 'held') {
    // An unreadable acceptance: the registrar may hold it. Keep the claim
    // pending; it expires if nothing comes of it.
    return fail(503, 'REGISTRAR_UNAVAILABLE');
  }
  // Success only once the claim is durable. If it changed meanwhile (it
  // cannot within the claim's TTL), the outcome is reported as unknown and the
  // status read settles it.
  if (!(await accept())) return fail(503, 'REGISTRAR_UNAVAILABLE');
  return { status: 202, body: { success: true, autoRegistration: data } };
}

/** The owner's own read of the automatic request. Same 404 for unknown and not-yours. */
export const OWNED_WEBSITE_STATION_SQL = `SELECT station_id FROM weather_stations
      WHERE station_id = $1 AND lower(owner_address) = $2 LIMIT 1`;

/** The station's claim with whether it may be released. $1 station. */
export const SELECT_STATION_CLAIM_SQL = `SELECT c.device_hash, c.status, c.attempt,
            ${PENDING_EXPIRED} AS pending_expired,
            ${ACCEPTED_EXPIRED} AS accepted_expired
       FROM website_station_device_claims c
      WHERE c.station_id = $1`;

/**
 * What {@link releaseStaleStationClaim} did: `none` (no claim), `not_owner`,
 * `current` (the claim has not expired: kept), `held` (the registrar still
 * holds the station's request: kept and refreshed), `released`, or
 * `unavailable` (the registrar could not be asked: kept), or `busy` (an
 * automatic registration of the station is under way: nothing done, try again).
 */
export type ClaimRecovery = 'none' | 'not_owner' | 'current' | 'held' | 'released' | 'unavailable' | 'busy';

/**
 * Release the caller's station's device claim when it has expired AND the
 * registrar confirms it holds no live request for the station (refused,
 * unknown or never stored). Then a device change can go through registration
 * again. Every other case keeps the claim. Run outside any registration
 * transaction: it asks the registrar over the network.
 */
export async function releaseStaleStationClaim(
  deps: Pick<AutoRegistrationDeps, 'pool' | 'config' | 'transport'>,
  walletAddress: unknown,
  stationId: string,
): Promise<ClaimRecovery> {
  const caller = owner(walletAddress);
  if (!caller || !NEUTRAL_STATION_ID_RE.test(stationId)) return 'not_owner';
  // Ownership first, then a bounded wait for a registration under way.
  const owned = await deps.pool.query(OWNED_WEBSITE_STATION_SQL, [stationId, caller]);
  if ((owned.rows ?? []).length === 0) return 'not_owner';
  return withStationClaimLock(deps.pool, stationId, { wait: true },
    () => releaseStaleStationClaimLocked(deps, walletAddress, stationId),
    (): ClaimRecovery => 'busy');
}

async function releaseStaleStationClaimLocked(
  deps: Pick<AutoRegistrationDeps, 'pool' | 'config' | 'transport'>,
  walletAddress: unknown,
  stationId: string,
): Promise<ClaimRecovery> {
  const caller = owner(walletAddress);
  if (!caller || !NEUTRAL_STATION_ID_RE.test(stationId)) return 'not_owner';
  const owned = await deps.pool.query(OWNED_WEBSITE_STATION_SQL, [stationId, caller]);
  if ((owned.rows ?? []).length === 0) return 'not_owner';
  const claim = (await deps.pool.query(SELECT_STATION_CLAIM_SQL, [stationId])).rows?.[0];
  if (!claim) return 'none';
  if (claim.pending_expired !== true && claim.accepted_expired !== true) return 'current';
  const holds = await registrarHolds(deps, stationId);
  if (holds === null) return 'unavailable';
  if (holds) {
    await deps.pool.query(ACCEPT_CLAIM_SQL, [claim.device_hash, claim.attempt]);
    return 'held';
  }
  const dropped = await deps.pool.query(DROP_EXPIRED_CLAIM_SQL, [claim.device_hash, claim.attempt, claim.status]);
  return (dropped.rows ?? []).length === 1 ? 'released' : 'current';
}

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
  // The claim this read may reconcile is fixed now, before the registrar is asked.
  const pending = (await deps.pool.query(SELECT_STATION_PENDING_CLAIM_SQL, [stationId])).rows?.[0] as
    { device_hash: string; attempt: string } | undefined;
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
  // The registrar holds it: a claim left pending by an unknown outcome becomes durable.
  if (pending && LIVE_STATUSES.has(String(data.status))) {
    await deps.pool.query(ACCEPT_STATION_CLAIMS_SQL, [stationId, pending.device_hash, pending.attempt]);
  }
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
