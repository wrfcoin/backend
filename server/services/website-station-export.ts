/**
 * Operator export of website stations that are waiting for their on-chain
 * registration. The companion of mobile-station-export.ts, for stations
 * connected on the website; the CLI wrapper is
 * scripts/export-website-station-registrations.ts.
 *
 * Nothing here signs anything, reads a governance key, or talks to the chain.
 * The artifact carries the OWNER's public proof (owner pubkey + the owner's
 * signature over core4's station ownership message) so the owner's batch can
 * assemble the StationRegistration.
 *
 * The export never changes a row. A station leaves the waiting list only when
 * the chain station sync sees it in the chain registry, so running the export
 * twice gives the same rows until then.
 *
 * A station is exported only when ALL of this holds:
 *  - its proof is stored and the row is waiting (never `blocked`);
 *  - the station is active and still belongs to the wallet that signed;
 *  - its provider credentials are stored and ingestion is active;
 *  - its id is a neutral server-issued id (`pws-` + 16 hex), or the operator
 *    named it with --allow-id. A station id is public on chain for good, and
 *    older ids hold the name the owner typed;
 *  - it is REPORTING: a fresh read of the provider, made here with the
 *    station's stored credentials, shows a reading from the station's own
 *    device (the MAC bound to it) in the last 24 hours.
 * The first four are in the SQL, so a row that fails one never takes a place
 * in the batch window. Stations that are waiting but not exported are listed
 * with a fixed reason.
 *
 * Why the provider and not a table: nothing writes `weather_data` on the
 * deployed backend, and the chain knows nothing of a station before it is
 * registered. The collector reads a provider station the same way (core4
 * tests/security/lib/ambient-pipeline.cjs: GET /v1/devices with the station's
 * keys, the device picked by its exact MAC), so this checks what the collector
 * will later submit. One provider request per station, paced, 10 s timeout.
 * Credentials and provider payloads are never logged or printed; a provider
 * error, timeout or 429 never exports a station.
 *
 * Coordinates leave here at 0.1 degree only (owner ruling: what goes on chain
 * is public forever). Every row is re-verified first; a row that fails is
 * skipped and reported by station id and a fixed reason only.
 */
import { buildStationOwnershipMessage, isReservedMobileStationId } from '../../shared/mobile-station-messages.js';
import { verifyEd25519SignatureBytes } from '../routes/wallet-auth-service.js';
import { toStorageGrid } from '../utils/coordinate-grid.js';
import { sameMac, storedMacHex } from '../utils/device-mac.js';
import {
  ACTIVE_INGESTION_SQL,
  NEUTRAL_STATION_ID_RE,
  RECENT_OBSERVATION_HOURS,
  WEBSITE_STATION_ID_RE,
  ownerAddressFromPubkey,
} from './website-station-chain-registration.js';
import { ecowittLatestObservationMs, ecowittRealTimeUrl } from './ecowitt-client.js';

export const WEBSITE_EXPORT_VERSION = 'website_station_registration_export_v1';
/** What the chain record says the device is. Free text on chain; fixed here. */
export const WEBSITE_EXPORT_HARDWARE_MODEL = 'personal-weather-station';
/** A home station nobody has calibrated has earned no tier; raising it is a governance call. */
export const WEBSITE_EXPORT_DATA_QUALITY_TIER = 'unverified' as const;

/** Stored provider credentials, still encrypted. Never printed, never written to the artifact. */
export interface EncryptedProviderCredentials {
  encryptedApiKey: string;
  keyIv: string;
  keyTag: string;
  encryptedAppKey: string | null;
  appIv: string | null;
  appTag: string | null;
}

/**
 * `provider` = a fresh provider read showed a reading from the station's device in the last
 * 24 hours; `confirmed` = the caller saw exactly that in a look just before this export (see
 * --confirmed-reporting).
 */
export type ReportingSource = 'provider' | 'confirmed';

export interface WebsiteExportRow {
  stationId: string;
  ownerAddress: string;
  ownerPubkey: string;
  ownershipSignature: string;
  /** The owner on the weather_stations row; must equal ownerAddress. */
  stationOwnerAddress: string;
  isActive: boolean;
  latitude: number | null;
  longitude: number | null;
  /** The device this station is bound to, and its stored keys: used for the provider read only. */
  mac?: string | null;
  /** The station's provider (ambient unless the Ecowitt switch is on and the station is Ecowitt). */
  provider?: 'ambient' | 'ecowitt';
  credentials?: EncryptedProviderCredentials | null;
  /** Set by resolveReporting. */
  reportingSource?: ReportingSource;
  lastObservationAgeMinutes?: number | null;
}

/** What the dry run shows per row: the source and the minutes since the last reading. Nothing else. */
export interface WebsiteExportEvidence {
  source: ReportingSource;
  last_observation_age_minutes: number | null;
}

export interface WebsiteExportStation {
  station_id: string;
  owner_address: string;
  owner_pubkey: string;
  owner_signature: string;
  /** The 0.1 degree grid point. Never finer. */
  latitude: number;
  longitude: number;
  hardware_model: typeof WEBSITE_EXPORT_HARDWARE_MODEL;
  chain_id: string;
  network_id: string;
  provenance_class: 'real';
  data_quality_tier: typeof WEBSITE_EXPORT_DATA_QUALITY_TIER;
  evidence: WebsiteExportEvidence;
}

/**
 * The exact row core4 `wrfcoin station build-registration --batch` accepts
 * (serde deny_unknown_fields): the same ten keys the phone export writes.
 */
export interface WebsiteCliBatchRow {
  station_id: string;
  owner_address: string;
  owner_pubkey: string;
  owner_signature: string;
  latitude: number;
  longitude: number;
  hardware_model: typeof WEBSITE_EXPORT_HARDWARE_MODEL;
  provenance_class: 'real';
  data_quality_tier: typeof WEBSITE_EXPORT_DATA_QUALITY_TIER;
  submitted_at: number;
  expected_nonce?: number;
}

export interface WebsiteExportArtifact {
  version: typeof WEBSITE_EXPORT_VERSION;
  chainId: string;
  networkId: string;
  batchId: string;
  stations: WebsiteExportStation[];
  /** Waiting stations that are NOT in this batch, by id and fixed reason only. */
  not_exported: WebsiteSkippedRow[];
}

export interface WebsiteSkippedRow {
  stationId: string;
  reason: string;
}

/** True only for a number that already sits on the 0.1 degree grid, inside `limit`. */
export function onTenthGrid(value: unknown, limit: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Math.abs(value) <= limit &&
    Number((Math.round(value * 10) / 10).toFixed(1)) === value
  );
}

/** Degrees at 0.1, without float drift and never "-0". */
function gridPoint(value: number): number {
  return Number(toStorageGrid(value).toFixed(1)) + 0;
}

function rowProblem(row: WebsiteExportRow, chainId: string, networkId: string): string | null {
  if (typeof row.stationId !== 'string' || !WEBSITE_STATION_ID_RE.test(row.stationId)) return 'station id is not a website station id';
  if (isReservedMobileStationId(row.stationId)) return 'phone stations use the phone export';
  if (typeof row.ownerAddress !== 'string' || !/^0x[0-9a-f]{40}$/.test(row.ownerAddress)) return 'owner address is not a chain address';
  if (typeof row.stationOwnerAddress !== 'string' || row.stationOwnerAddress.trim().toLowerCase() !== row.ownerAddress) {
    return 'the station now belongs to a different owner';
  }
  if (row.isActive !== true) return 'station is not active';
  if (typeof row.ownerPubkey !== 'string' || !/^[0-9a-f]{64}$/.test(row.ownerPubkey)) return 'owner pubkey is not 32-byte hex';
  if (typeof row.ownershipSignature !== 'string' || !/^[0-9a-f]{128}$/.test(row.ownershipSignature)) {
    return 'ownership signature is not 64-byte hex';
  }
  if (
    typeof row.latitude !== 'number' || typeof row.longitude !== 'number' ||
    !Number.isFinite(row.latitude) || !Number.isFinite(row.longitude) ||
    Math.abs(row.latitude) > 90 || Math.abs(row.longitude) > 180
  ) {
    return 'station has no usable position';
  }
  if (ownerAddressFromPubkey(row.ownerPubkey) !== row.ownerAddress) return 'owner is not derived from the owner pubkey';
  const message = buildStationOwnershipMessage({
    chainId, networkId, stationId: row.stationId, ownerAddress: row.ownerAddress,
  });
  if (!verifyEd25519SignatureBytes(row.ownerPubkey, row.ownershipSignature, message)) {
    return 'ownership signature does not verify';
  }
  return null;
}

/** Deterministic: rows are ordered by station id, no clock is read. Credentials never reach the artifact. */
export function buildWebsiteExportArtifact(
  rows: WebsiteExportRow[],
  opts: { chainId: string; networkId: string; batchId: string },
): { artifact: WebsiteExportArtifact; skipped: WebsiteSkippedRow[] } {
  const stations: WebsiteExportStation[] = [];
  const skipped: WebsiteSkippedRow[] = [];
  const seen = new Set<string>();
  for (const row of [...rows].sort((a, b) => (a.stationId < b.stationId ? -1 : a.stationId > b.stationId ? 1 : 0))) {
    const problem = seen.has(row.stationId) ? 'station appears twice' : rowProblem(row, opts.chainId, opts.networkId);
    if (problem) {
      skipped.push({ stationId: WEBSITE_STATION_ID_RE.test(String(row.stationId)) ? row.stationId : '<invalid id>', reason: problem });
      continue;
    }
    seen.add(row.stationId);
    const latitude = gridPoint(row.latitude as number);
    const longitude = gridPoint(row.longitude as number);
    // Belt and braces: nothing finer than 0.1 degree is ever written.
    if (!onTenthGrid(latitude, 90) || !onTenthGrid(longitude, 180)) {
      skipped.push({ stationId: row.stationId, reason: 'position could not be put on the 0.1 degree grid' });
      continue;
    }
    stations.push({
      station_id: row.stationId,
      owner_address: row.ownerAddress,
      owner_pubkey: row.ownerPubkey,
      owner_signature: row.ownershipSignature,
      latitude,
      longitude,
      hardware_model: WEBSITE_EXPORT_HARDWARE_MODEL,
      chain_id: opts.chainId,
      network_id: opts.networkId,
      provenance_class: 'real',
      data_quality_tier: WEBSITE_EXPORT_DATA_QUALITY_TIER,
      evidence: {
        source: row.reportingSource ?? 'provider',
        last_observation_age_minutes:
          typeof row.lastObservationAgeMinutes === 'number' && Number.isFinite(row.lastObservationAgeMinutes)
            ? Math.max(0, Math.floor(row.lastObservationAgeMinutes))
            : null,
      },
    });
  }
  return {
    artifact: {
      version: WEBSITE_EXPORT_VERSION, chainId: opts.chainId, networkId: opts.networkId, batchId: opts.batchId,
      stations, not_exported: [],
    },
    skipped,
  };
}

/** Bare array, input order kept, only the keys core4 accepts. `submittedAt` comes from the operator. */
export function buildWebsiteCliBatch(stations: WebsiteExportStation[], submittedAt: number): WebsiteCliBatchRow[] {
  return stations.map((s) => ({
    station_id: s.station_id,
    owner_address: s.owner_address,
    owner_pubkey: s.owner_pubkey,
    owner_signature: s.owner_signature,
    latitude: s.latitude,
    longitude: s.longitude,
    hardware_model: s.hardware_model,
    provenance_class: s.provenance_class,
    data_quality_tier: s.data_quality_tier,
    submitted_at: submittedAt,
  }));
}

export interface WebsiteExportPool {
  query: (sql: string, params?: unknown[]) => Promise<{ rows?: any[]; rowCount?: number | null }>;
}

/**
 * Read-only. The oldest waiting stations that pass every rule the database can
 * check, first. Those rules are in the WHERE clause, so a row that fails one
 * never uses a place in the LIMIT window. Whether a station is REPORTING is
 * settled afterwards by a fresh provider read (resolveReporting), with the
 * device MAC and the stored (still encrypted) credentials selected here. $2 is
 * the operator's allow-list of ids that are not neutral server-issued ids,
 * comma-joined (a station id has no comma).
 */
export const SELECT_READY_WEBSITE_STATIONS_SQL = `SELECT r.station_id, r.owner_address, r.owner_pubkey, r.ownership_signature,
            w.owner_address AS station_owner_address, w.is_active, w.latitude, w.longitude,
            w.metadata->>'mac' AS mac,
            c.encrypted_api_key, c.key_iv, c.key_tag, c.encrypted_app_key, c.app_iv, c.app_tag
       FROM website_station_chain_registrations r
       JOIN weather_stations w ON w.station_id = r.station_id
       LEFT JOIN station_provider_credentials c ON c.station_id = w.station_id AND c.provider = 'ambient'
      WHERE r.status = 'db_only'
        AND w.is_active = true
        AND lower(w.owner_address) = r.owner_address
        AND w.latitude IS NOT NULL AND w.longitude IS NOT NULL
        AND ${ACTIVE_INGESTION_SQL}
        AND (r.station_id ~ '^pws-[0-9a-f]{16}$' OR r.station_id = ANY(string_to_array($2::text, ',')))
      ORDER BY r.created_at, r.station_id
      LIMIT $1`;

/**
 * The same read with Ecowitt switched on: each station's keys are those of ITS
 * OWN provider (ambient for an untagged legacy row), and the provider is
 * returned so the right provider is asked. With the switch off the export uses
 * SELECT_READY_WEBSITE_STATIONS_SQL unchanged.
 */
export const SELECT_READY_WEBSITE_STATIONS_ECOWITT_SQL = SELECT_READY_WEBSITE_STATIONS_SQL
  .replace(
    'w.metadata->>\'mac\' AS mac,',
    'w.metadata->>\'mac\' AS mac, lower(btrim(COALESCE(w.metadata->>\'provider\', \'ambient\'))) AS provider,',
  )
  .replace(
    'c.provider = \'ambient\'',
    'c.provider = lower(btrim(COALESCE(w.metadata->>\'provider\', \'ambient\'))) AND c.provider IN (\'ambient\', \'ecowitt\')',
  );

/** Read-only. Waiting stations that are NOT ready, with the first rule each one fails. For the report only. */
export const SELECT_NOT_READY_WEBSITE_STATIONS_SQL = `SELECT station_id, reason FROM (
       SELECT r.station_id, r.created_at,
              CASE
                WHEN w.is_active IS NOT TRUE THEN 'station is not active'
                WHEN lower(w.owner_address) <> r.owner_address THEN 'the station now belongs to a different owner'
                WHEN w.latitude IS NULL OR w.longitude IS NULL THEN 'station has no usable position'
                WHEN NOT ${ACTIVE_INGESTION_SQL} THEN 'provider credentials are not verified or ingestion is not active'
                WHEN NOT (r.station_id ~ '^pws-[0-9a-f]{16}$' OR r.station_id = ANY(string_to_array($2::text, ',')))
                  THEN 'station id is not a neutral id (it may hold a name); pass --allow-id to include it'
              END AS reason
         FROM website_station_chain_registrations r
         JOIN weather_stations w ON w.station_id = r.station_id
        WHERE r.status = 'db_only') waiting
      WHERE reason IS NOT NULL
      ORDER BY created_at, station_id
      LIMIT $1`;

export const NOT_READY_REPORT_LIMIT = 200;
/** How many waiting stations one export looks at when deciding who is reporting. */
export const CANDIDATE_WINDOW = 200;

export const REASON_STATION_REPORT = 'station_report: no reading from this station\'s device in the last 24 hours';
export const REASON_PROVIDER_UNREACHABLE = 'provider_unreachable: the provider could not be read for this station; not exported this run';
export const REASON_CREDENTIALS_INCOMPLETE = 'credentials_incomplete: the station has no bound device or no stored application key; its owner must connect it again';
export const REASON_NOT_CHECKED = 'not_checked: this run had used its provider checks before reaching this station; run again';
/** One look makes at most this many provider reads per requested station. */
export const PROVIDER_CHECKS_PER_LIMIT = 3;

export async function selectReadyWebsiteRows(
  pool: WebsiteExportPool,
  limit: number,
  allowIds: string[] = [],
  options: { ecowittEnabled?: boolean } = {},
): Promise<WebsiteExportRow[]> {
  const ecowitt = options.ecowittEnabled === true;
  const sql = ecowitt ? SELECT_READY_WEBSITE_STATIONS_ECOWITT_SQL : SELECT_READY_WEBSITE_STATIONS_SQL;
  const res = await pool.query(sql, [limit, allowIds.join(',')]);
  const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
  return (res.rows ?? []).map((r) => ({
    stationId: r.station_id,
    ownerAddress: r.owner_address,
    ownerPubkey: r.owner_pubkey,
    ownershipSignature: r.ownership_signature,
    stationOwnerAddress: r.station_owner_address,
    isActive: r.is_active === true,
    latitude: r.latitude === null || r.latitude === undefined ? null : Number(r.latitude),
    longitude: r.longitude === null || r.longitude === undefined ? null : Number(r.longitude),
    mac: text(r.mac),
    ...(ecowitt ? { provider: r.provider === 'ecowitt' ? 'ecowitt' as const : 'ambient' as const } : {}),
    credentials: text(r.encrypted_api_key) && text(r.key_iv) && text(r.key_tag)
      ? {
        encryptedApiKey: r.encrypted_api_key, keyIv: r.key_iv, keyTag: r.key_tag,
        encryptedAppKey: text(r.encrypted_app_key), appIv: text(r.app_iv), appTag: text(r.app_tag),
      }
      : null,
  }));
}

export async function selectNotReadyWebsiteRows(
  pool: WebsiteExportPool,
  allowIds: string[] = [],
): Promise<WebsiteSkippedRow[]> {
  const res = await pool.query(SELECT_NOT_READY_WEBSITE_STATIONS_SQL, [NOT_READY_REPORT_LIMIT, allowIds.join(',')]);
  return (res.rows ?? []).map((r) => ({
    stationId: WEBSITE_STATION_ID_RE.test(String(r.station_id)) ? String(r.station_id) : '<invalid id>',
    reason: String(r.reason),
  }));
}

/**
 * The outcome of one fresh provider read for one station.
 *  - fresh:       the station's device has a reading in the last 24 hours;
 *  - stale:       the device is there, its last reading is older (or it has none);
 *  - no_device:   the account answered, but the station's device (its MAC) is not on it;
 *  - unreachable: error, timeout, 429, a bad answer, or credentials that could not be read.
 */
export type ProviderCheck =
  | { kind: 'fresh'; ageMinutes: number }
  | { kind: 'stale' }
  | { kind: 'no_device' }
  | { kind: 'unreachable' };
export type ProviderChecker = (row: WebsiteExportRow) => Promise<ProviderCheck>;

/** True when the row has what a provider read needs: a bound device and both stored keys. */
export function hasProviderCredentials(row: WebsiteExportRow): boolean {
  const stored = row.credentials;
  return storedMacHex(row.mac) !== null && !!stored && !!stored.encryptedAppKey && !!stored.appIv && !!stored.appTag;
}

/**
 * Settle who is reporting.
 *
 * WITH confirmed ids (the batch tool's stamped export, inside the signing window): NO provider
 * read is made, for anyone. Only the confirmed ids are ready; every other candidate is simply
 * not part of this run. However many stale stations are ahead in the queue, this takes no time.
 *
 * WITHOUT confirmed ids (the look): one provider read per station until `limit` stations are
 * ready or the look has made `limit x PROVIDER_CHECKS_PER_LIMIT` reads. The walk is oldest first
 * from a start that `rotation` moves on, so the same stale stations do not use up every look.
 * A fresh reading from the station's own device: ready. A stale reading or a missing device:
 * `station_report`. No bound device or no application key: `credentials_incomplete` (no read is
 * made). An error, or no checker: `provider_unreachable`. Not reached: `not_checked`. A station
 * is never exported on an error. `shouldStop` ends the walk early (the caller's deadline).
 */
export async function resolveReporting(
  candidates: WebsiteExportRow[],
  limit: number,
  options: {
    providerCheck?: ProviderChecker; confirmed?: string[]; rotation?: number; shouldStop?: () => boolean;
  } = {},
): Promise<{ ready: WebsiteExportRow[]; notReady: WebsiteSkippedRow[]; checks: number; stopped: boolean }> {
  const ready: WebsiteExportRow[] = [];
  const notReady: WebsiteSkippedRow[] = [];
  const confirmed = new Set(options.confirmed ?? []);
  if (confirmed.size > 0) {
    for (const row of candidates) {
      if (ready.length >= limit) break;
      if (confirmed.has(row.stationId)) ready.push({ ...row, reportingSource: 'confirmed', lastObservationAgeMinutes: null });
    }
    return { ready, notReady, checks: 0, stopped: false };
  }
  const maxChecks = limit * PROVIDER_CHECKS_PER_LIMIT;
  const rotation = Number.isSafeInteger(options.rotation) && (options.rotation as number) > 0 ? (options.rotation as number) : 0;
  const start = candidates.length > maxChecks ? (rotation * maxChecks) % candidates.length : 0;
  const walk = [...candidates.slice(start), ...candidates.slice(0, start)];
  let checks = 0;
  let stopped = false;
  for (const row of walk) {
    if (ready.length >= limit) break;
    if (!hasProviderCredentials(row)) {
      notReady.push({ stationId: row.stationId, reason: REASON_CREDENTIALS_INCOMPLETE });
      continue;
    }
    if (!stopped && options.shouldStop?.()) stopped = true;
    if (stopped || checks >= maxChecks) {
      notReady.push({ stationId: row.stationId, reason: REASON_NOT_CHECKED });
      continue;
    }
    let seen: ProviderCheck = { kind: 'unreachable' };
    if (options.providerCheck) {
      checks += 1;
      try {
        seen = await options.providerCheck(row);
      } catch {
        seen = { kind: 'unreachable' };
      }
    }
    if (seen.kind === 'fresh' && Number.isFinite(seen.ageMinutes) && seen.ageMinutes >= 0) {
      ready.push({ ...row, reportingSource: 'provider', lastObservationAgeMinutes: seen.ageMinutes });
    } else if (seen.kind === 'stale' || seen.kind === 'no_device') {
      notReady.push({ stationId: row.stationId, reason: REASON_STATION_REPORT });
    } else {
      notReady.push({ stationId: row.stationId, reason: REASON_PROVIDER_UNREACHABLE });
    }
  }
  return { ready, notReady, checks, stopped };
}


export const AMBIENT_DEVICES_URL = 'https://rt.ambientweather.net/v1/devices';
export { ECOWITT_REAL_TIME_URL } from './ecowitt-client.js';
export const PROVIDER_TIMEOUT_MS = 10_000;
/** Ambient allows one request a second per key; this is also the pace between stations. */
export const DEFAULT_PROVIDER_MIN_INTERVAL_MS = 1_000;

export function resolveProviderMinIntervalMs(raw: string | undefined): number {
  const n = Number(raw);
  // Never faster than the provider's own limit, whatever the setting says.
  return Number.isFinite(n) && n >= DEFAULT_PROVIDER_MIN_INTERVAL_MS ? Math.floor(n) : DEFAULT_PROVIDER_MIN_INTERVAL_MS;
}

/** The provider's answer is never read past this many bytes. */
export const PROVIDER_MAX_BODY_BYTES = 1024 * 1024;

/**
 * `redirect: 'error'`: the keys are in the query string, so a redirect is never followed.
 * `text(maxBytes)` must reject when the body is larger than `maxBytes`.
 */
export type ProviderFetch = (
  url: string,
  init: { method: 'GET'; signal: globalThis.AbortSignal; redirect: 'error' },
) => Promise<{ ok: boolean; status: number; text: (maxBytes: number) => Promise<string> }>;

interface FetchLikeResponse {
  ok: boolean;
  status: number;
  headers?: { get: (name: string) => string | null };
  body?: { getReader: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }>; cancel: () => Promise<unknown> } } | null;
  text?: () => Promise<string>;
}

/**
 * Wraps the platform `fetch` as a ProviderFetch whose body read stops at the cap: a declared
 * length over the cap is refused before reading, and a streamed body is cancelled the moment it
 * passes the cap.
 */
export function cappedProviderFetch(
  fetchImpl: (url: string, init: { method: 'GET'; signal: globalThis.AbortSignal; redirect: 'error' }) => Promise<FetchLikeResponse>,
): ProviderFetch {
  return async (url, init) => {
    const res = await fetchImpl(url, init);
    return {
      ok: res.ok,
      status: res.status,
      text: async (maxBytes) => {
        const declared = Number(res.headers?.get('content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) throw new Error('provider answer too large');
        const reader = res.body?.getReader();
        if (!reader) {
          const whole = await (res.text ? res.text() : Promise.resolve(''));
          if (Buffer.byteLength(whole, 'utf8') > maxBytes) throw new Error('provider answer too large');
          return whole;
        }
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value?.byteLength ?? 0;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error('provider answer too large');
          }
          if (value) chunks.push(value);
        }
        return Buffer.concat(chunks).toString('utf8');
      },
    };
  };
}

/**
 * The provider check for Ambient stations: the same read the registration used to validate the
 * keys and the collector uses to fetch readings (GET /v1/devices with the station's own keys),
 * then the device picked by its exact MAC and the time of its last reading.
 *
 * One request per station; requests start at least `minIntervalMs` apart; each has a 10 s
 * timeout. Nothing is logged here, and nothing from the request (its URL carries the keys) or
 * from the answer leaves this function except the outcome and a whole number of minutes.
 */
export function ambientProviderChecker(deps: {
  fetchFn: ProviderFetch;
  /** Decrypts one stored credential; throws when it cannot. */
  decrypt: (value: { encrypted: string; iv: string; tag: string }) => string;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  minIntervalMs?: number;
  timeoutMs?: number;
}): ProviderChecker {
  const now = deps.now ?? Date.now;
  const minInterval = deps.minIntervalMs ?? DEFAULT_PROVIDER_MIN_INTERVAL_MS;
  const timeoutMs = deps.timeoutMs ?? PROVIDER_TIMEOUT_MS;
  let lastStart: number | null = null;
  return async (row) => {
    const mac = storedMacHex(row.mac);
    const stored = row.credentials;
    // resolveReporting reports these as `credentials_incomplete` and never gets here with them.
    if (mac === null || !hasProviderCredentials(row) || !stored || !stored.encryptedAppKey || !stored.appIv || !stored.appTag) return { kind: 'unreachable' };
    let apiKey: string;
    let appKey: string;
    try {
      apiKey = deps.decrypt({ encrypted: stored.encryptedApiKey, iv: stored.keyIv, tag: stored.keyTag });
      appKey = deps.decrypt({ encrypted: stored.encryptedAppKey, iv: stored.appIv, tag: stored.appTag });
    } catch {
      return { kind: 'unreachable' };
    }
    if (lastStart !== null) {
      const wait = lastStart + minInterval - now();
      if (wait > 0) await deps.sleep(wait);
    }
    lastStart = now();
    const controller = new globalThis.AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let payload: unknown;
    try {
      const url = `${AMBIENT_DEVICES_URL}?applicationKey=${encodeURIComponent(appKey)}&apiKey=${encodeURIComponent(apiKey)}`;
      // A redirect is an error: the keys are in the query string and are sent nowhere else.
      const res = await deps.fetchFn(url, { method: 'GET', signal: controller.signal, redirect: 'error' });
      if (!res.ok) return { kind: 'unreachable' };
      // At most PROVIDER_MAX_BODY_BYTES are read; a larger or unparsable answer is a failed read.
      payload = JSON.parse(await res.text(PROVIDER_MAX_BODY_BYTES));
    } catch {
      // Error, timeout or abort. The message can carry the URL (and so the keys): it is dropped.
      return { kind: 'unreachable' };
    } finally {
      clearTimeout(timer);
    }
    if (!Array.isArray(payload)) return { kind: 'unreachable' };
    const device = payload.find((d) => sameMac((d as { macAddress?: unknown } | null)?.macAddress, mac)) as
      | { lastData?: { dateutc?: unknown } }
      | undefined;
    if (!device) return { kind: 'no_device' };
    const stamp = Number(device.lastData?.dateutc);
    const at = now();
    if (!Number.isFinite(stamp) || stamp <= 0 || stamp > at + 5 * 60_000) return { kind: 'stale' };
    const ageMs = Math.max(0, at - stamp);
    if (ageMs > RECENT_OBSERVATION_HOURS * 3_600_000) return { kind: 'stale' };
    return { kind: 'fresh', ageMinutes: Math.floor(ageMs / 60_000) };
  };
}

/**
 * The provider check for Ecowitt stations: the device's latest reading
 * (device/real_time with the station's own keys and its MAC) and its newest
 * timestamp. Same pacing, timeout, size cap, redirect refusal and silence as the
 * Ambient check. Ecowitt answers HTTP 200 with a non-zero `code` for a bad key,
 * a MAC that is not on the account or a busy server; all of them are
 * `unreachable` (the station waits for the next run), never `fresh`.
 */
export function ecowittProviderChecker(deps: Parameters<typeof ambientProviderChecker>[0]): ProviderChecker {
  const now = deps.now ?? Date.now;
  const minInterval = deps.minIntervalMs ?? DEFAULT_PROVIDER_MIN_INTERVAL_MS;
  const timeoutMs = deps.timeoutMs ?? PROVIDER_TIMEOUT_MS;
  let lastStart: number | null = null;
  return async (row) => {
    const hex = storedMacHex(row.mac);
    const stored = row.credentials;
    if (hex === null || !hasProviderCredentials(row) || !stored || !stored.encryptedAppKey || !stored.appIv || !stored.appTag) return { kind: 'unreachable' };
    let apiKey: string;
    let applicationKey: string;
    try {
      apiKey = deps.decrypt({ encrypted: stored.encryptedApiKey, iv: stored.keyIv, tag: stored.keyTag });
      applicationKey = deps.decrypt({ encrypted: stored.encryptedAppKey, iv: stored.appIv, tag: stored.appTag });
    } catch {
      return { kind: 'unreachable' };
    }
    if (lastStart !== null) {
      const wait = lastStart + minInterval - now();
      if (wait > 0) await deps.sleep(wait);
    }
    lastStart = now();
    const controller = new globalThis.AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let payload: unknown;
    try {
      const mac = hex.toUpperCase().match(/.{2}/g)!.join(':');
      const res = await deps.fetchFn(ecowittRealTimeUrl(applicationKey, apiKey, mac), { method: 'GET', signal: controller.signal, redirect: 'error' });
      if (!res.ok) return { kind: 'unreachable' };
      payload = JSON.parse(await res.text(PROVIDER_MAX_BODY_BYTES));
    } catch {
      // Error, timeout or abort. The message can carry the URL (and so the keys): it is dropped.
      return { kind: 'unreachable' };
    } finally {
      clearTimeout(timer);
    }
    const code = (payload as { code?: unknown } | null)?.code;
    if (code !== 0 && code !== '0') return { kind: 'unreachable' };
    // The collector ignores future fields, even within a few seconds of the local clock.
    const at = now();
    const stamp = ecowittLatestObservationMs(payload, at);
    if (stamp === null) return { kind: 'stale' };
    const ageMs = Math.max(0, at - stamp);
    if (ageMs > RECENT_OBSERVATION_HOURS * 3_600_000) return { kind: 'stale' };
    return { kind: 'fresh', ageMinutes: Math.floor(ageMs / 60_000) };
  };
}

/** Sends each row to its own provider's check; a row with no provider tag is Ambient. */
export function providerCheckerByProvider(checkers: { ambient: ProviderChecker; ecowitt?: ProviderChecker }): ProviderChecker {
  return async (row) => {
    if (row.provider === 'ecowitt') return checkers.ecowitt ? checkers.ecowitt(row) : { kind: 'unreachable' };
    return checkers.ambient(row);
  };
}

// The same calibration the phone export uses: 21 complete rows fit under the
// node's 64 KiB artifact ceiling, 22 do not. The CLI still enforces real bytes.
export const MAX_WEBSITE_STATION_EXPORT_ROWS = 21;
export const MAX_WEBSITE_STATION_CLI_INPUT_BYTES = 64 * 1024;

interface MainnetPreflight {
  genesis: string;
  nodeRead(path: string): Promise<{status: number; payload: any}>;
}

/** Offline signing happens elsewhere. Never guess a nonce, accept a generic
 * 404, or stamp a site already in the registry as an initial enrollment. */
async function firstEnrollments(
  rows: WebsiteCliBatchRow[], preflight?: MainnetPreflight,
): Promise<WebsiteCliBatchRow[]> {
  const expected = preflight?.genesis?.replace(/^0x/, '').toLowerCase();
  if (!preflight || !expected || !/^[a-f0-9]{64}$/.test(expected) || /^0+$/.test(expected)) {
    throw new Error('missing first block');
  }
  const reply = await preflight.nodeRead('/network/info');
  const info = reply.payload?.data ?? reply.payload;
  if (reply.status !== 200 || reply.payload?.ok === false || info?.chain_id !== '111'
      || info.network_id !== 'mainnet' || !Number.isSafeInteger(info.chain_height) || info.chain_height < 1
      || typeof info.genesis_hash !== 'string' || info.genesis_hash.replace(/^0x/, '').toLowerCase() !== expected) {
    throw new Error('unverified network');
  }
  const batch: WebsiteCliBatchRow[] = [];
  for (const row of rows) {
    if (!NEUTRAL_STATION_ID_RE.test(row.station_id)) throw new Error('non-neutral identifier');
    const { status, payload } = await preflight.nodeRead(
      `/transactions/station/registrations/${row.station_id}/owner-ledger`);
    if (status !== 404 || payload?.error?.code !== 'NOT_FOUND'
        || payload.error.message !== `station is not registered: ${row.station_id}`) {
      throw new Error('fresh owner ledger not established');
    }
    batch.push({ ...row, expected_nonce: 0 });
  }
  return batch;
}

export interface WebsiteExportCliDeps {
  mainnetPreflight?: MainnetPreflight;
  pool: WebsiteExportPool;
  /** null = WRFCOIN_CHAIN_ID / WRFCOIN_NETWORK_ID are not set: the export refuses to run. */
  chain: { chainId: string; networkId: string } | null;
  /** The fresh provider read. Absent = nothing can be shown to be reporting. */
  providerCheck?: ProviderChecker;
  /** ECOWITT_INGESTION_ENABLED: Ecowitt stations are read with their own keys (default off). */
  ecowittEnabled?: boolean;
  /**
   * Must never overwrite, and must never leave a half-written file under `path`: the wrapper
   * writes a temporary name beside it and links it into place.
   */
  writeFile: (path: string, data: string) => void;
  /** Milliseconds since the epoch; needed only for --not-after. */
  now?: () => number;
  /** Moves the look's starting station on from run to run (the wrapper derives it from the clock). */
  rotation?: number;
  log: (message: string) => void;
  error: (message: string) => void;
}

function safeCode(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? ` (${code})` : '';
}

const USAGE =
  'usage: export-website-station-registrations.ts --out <file> --batch-id <id> [--limit <1-21>] [--allow-id <station id>]... [--confirmed-reporting <station id>]... [--not-after <unix secs>] [--cli-batch-out <file> --submitted-at <unix secs>]';

/**
 * Exit codes: 0 exported, 2 nothing to export, 1 usage or database/file error.
 * The artifact is written on exit 2 as well (with no stations), so the reasons
 * in `not_exported` reach the operator. Output names station ids, counts, the
 * evidence source and minutes only: never an owner, a key, a signature, a
 * coordinate, a credential or a reading. There is no flag that changes a
 * database row.
 */
export async function runWebsiteExportCli(argv: string[], deps: WebsiteExportCliDeps): Promise<number> {
  const known = new Set(['--out', '--batch-id', '--limit', '--cli-batch-out', '--submitted-at', '--not-after']);
  const values = new Map<string, string>();
  // Ids the operator chose to put on chain although they are not neutral ids.
  const allowIds: string[] = [];
  // Ids the caller saw reporting in a look just before this run (the batch tool's stamped
  // export, which must be quick): no provider read is made for them.
  const confirmedIds: string[] = [];
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (name === '--allow-id' || name === '--confirmed-reporting') {
      const list = name === '--allow-id' ? allowIds : confirmedIds;
      if (value === undefined || !WEBSITE_STATION_ID_RE.test(value) || isReservedMobileStationId(value) || list.includes(value)) {
        deps.error(USAGE);
        return 1;
      }
      list.push(value);
      continue;
    }
    if (!known.has(name) || values.has(name) || value === undefined || value.startsWith('--')) {
      deps.error(USAGE);
      return 1;
    }
    values.set(name, value);
  }
  if (!deps.chain) {
    deps.error('WRFCOIN_CHAIN_ID and WRFCOIN_NETWORK_ID must be set: this export never assumes a chain; nothing read or written');
    return 1;
  }
  const out = values.get('--out');
  const batchId = values.get('--batch-id');
  const cliBatchOut = values.get('--cli-batch-out');
  const submittedAtRaw = values.get('--submitted-at');
  const limit = Number(values.get('--limit') ?? MAX_WEBSITE_STATION_EXPORT_ROWS);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_WEBSITE_STATION_EXPORT_ROWS) {
    deps.error(`--limit must be an integer from 1 to ${MAX_WEBSITE_STATION_EXPORT_ROWS}; split larger exports into separate batches`);
    return 1;
  }
  if (!out || !batchId || !/^[A-Za-z0-9._-]{1,64}$/.test(batchId)) {
    deps.error(USAGE);
    return 1;
  }
  const submittedAt = submittedAtRaw === undefined ? undefined : Number(submittedAtRaw);
  const cliFlagsOk =
    (cliBatchOut === undefined && submittedAtRaw === undefined) ||
    (cliBatchOut !== undefined &&
      cliBatchOut !== '' &&
      cliBatchOut !== out &&
      submittedAtRaw !== undefined &&
      /^[0-9]{1,15}$/.test(submittedAtRaw) &&
      Number.isSafeInteger(submittedAt) &&
      (submittedAt as number) > 0);
  if (!cliFlagsOk) {
    deps.error('--cli-batch-out <file> (different from --out) and --submitted-at <positive unix secs> must be given together');
    return 1;
  }
  // --not-after: the caller stops waiting for this run at that time and cleans up after it. Past
  // it, no further provider read is started and NOTHING is written, so a run whose caller was
  // killed cannot leave a file behind after the caller's cleanup.
  const notAfterRaw = values.get('--not-after');
  if (notAfterRaw !== undefined && (!/^[0-9]{1,15}$/.test(notAfterRaw) || !Number.isSafeInteger(Number(notAfterRaw)) || Number(notAfterRaw) <= 0)) {
    deps.error('--not-after must be a positive unix time in seconds');
    return 1;
  }
  const now = deps.now ?? Date.now;
  const pastDeadline = (): boolean => notAfterRaw !== undefined && now() >= Number(notAfterRaw) * 1000;
  try {
    const { chainId, networkId } = deps.chain;
    if ((chainId === '111') !== (networkId === 'mainnet')) {
      deps.error('inconsistent chain identity, nothing written');
      return 1;
    }
    const candidates = await selectReadyWebsiteRows(deps.pool, CANDIDATE_WINDOW, allowIds, { ecowittEnabled: deps.ecowittEnabled === true });
    const notReady = await selectNotReadyWebsiteRows(deps.pool, allowIds);
    const reporting = await resolveReporting(candidates, limit, {
      providerCheck: deps.providerCheck, confirmed: confirmedIds, rotation: deps.rotation, shouldStop: pastDeadline,
    });
    if (reporting.stopped || pastDeadline()) {
      deps.error('the --not-after time passed before this export finished; nothing written');
      return 1;
    }
    const rows = reporting.ready;
    const { artifact, skipped } = buildWebsiteExportArtifact(rows, { chainId, networkId, batchId });
    artifact.not_exported = [...skipped, ...notReady, ...reporting.notReady];
    if (chainId === '111') deps.log(`${artifact.not_exported.length} stations excluded`);
    else for (const s of artifact.not_exported) deps.error(`not exported ${s.stationId}: ${s.reason}`);
    let cliBatchData: string | undefined;
    if (cliBatchOut !== undefined && artifact.stations.length > 0) {
      let batch = buildWebsiteCliBatch(artifact.stations, submittedAt as number);
      if (chainId === '111') {
        try {
          batch = await firstEnrollments(batch, deps.mainnetPreflight);
        } catch {
          deps.error('Mainnet enrollment requires a verified node and new station with no owner history. Nothing written.');
          return 1;
        }
        if (pastDeadline()) {
          deps.error('export deadline passed during preflight. Nothing written.');
          return 1;
        }
      }
      cliBatchData = JSON.stringify(batch, null, 2) + '\n';
      const bytes = Buffer.byteLength(cliBatchData, 'utf8');
      if (bytes > MAX_WEBSITE_STATION_CLI_INPUT_BYTES) {
        deps.error(`projected CLI input is ${bytes} bytes; maximum ${MAX_WEBSITE_STATION_CLI_INPUT_BYTES}. Use a smaller --limit; nothing written`);
        return 1;
      }
    }
    // The whole projection is validated before either file is written. The artifact is written
    // even with no stations, so the operator can read why each waiting station was left out.
    deps.writeFile(out, JSON.stringify(artifact, null, 2) + '\n');
    if (artifact.stations.length === 0) {
      deps.error(`nothing to export (${candidates.length} candidate row(s) read, ${artifact.not_exported.length} not exported); the reasons are in ${out}`);
      return 2;
    }
    if (cliBatchOut !== undefined && cliBatchData !== undefined) {
      deps.writeFile(cliBatchOut, cliBatchData);
      deps.log(`wrote ${artifact.stations.length} core4 CLI batch row(s) to ${cliBatchOut}`);
    }
    deps.log(`wrote ${artifact.stations.length} station(s) to ${out} (batch ${batchId}, chain ${chainId}/${networkId})`);
    if (chainId !== '111') for (const s of artifact.stations) {
      const age = s.evidence.last_observation_age_minutes;
      const seen = s.evidence.source === 'confirmed'
        ? 'reporting confirmed by the caller'
        : `last reading ${age === null ? 'unknown' : `${age} min ago`}`;
      deps.log(
        `station ${s.station_id}: source ${s.evidence.source}; ${seen}`
        + (NEUTRAL_STATION_ID_RE.test(s.station_id) ? '' : ' (allowed by --allow-id)'),
      );
    }
    deps.log('no rows changed: a station leaves the waiting list only when the chain shows it registered');
    return 0;
  } catch (error) {
    deps.error(`export failed: database or file error${safeCode(error)} (details withheld)`);
    return 1;
  }
}
