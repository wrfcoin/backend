/**
 * Ecowitt cloud API v3, read with the STATION OWNER's own keys.
 *
 * The owner makes an Application Key and an API Key in their own ecowitt.net
 * account (User Center > Private Center). With them, the API lists the devices on
 * that account (each with its MAC) and returns a device's latest reading. That is
 * the whole surface used here:
 *
 *   GET https://api.ecowitt.net/api/v3/device/list?application_key=…&api_key=…
 *   GET https://api.ecowitt.net/api/v3/device/real_time?application_key=…&api_key=…&mac=…&call_back=…
 *
 * Every answer is wrapped: `{ code, msg, time, data }`, where `code` 0 is success
 * and any other code (bad key, bad MAC, busy) is a failure. A device list is
 * `data.list[]`; an account with no device answers `data: []` or an empty list.
 *
 * OFF by default: nothing calls this unless ECOWITT_INGESTION_ENABLED=true.
 *
 * Keys travel only in the query string to api.ecowitt.net over HTTPS, are never
 * logged, and never appear in a returned value or an error.
 */

export const ECOWITT_API_BASE = 'https://api.ecowitt.net/api/v3';
export const ECOWITT_DEVICE_LIST_URL = `${ECOWITT_API_BASE}/device/list`;
export const ECOWITT_REAL_TIME_URL = `${ECOWITT_API_BASE}/device/real_time`;

/** Metric units, asked for explicitly (Ecowitt's unit ids): °C, hPa, m/s, mm. */
export const ECOWITT_METRIC_UNITS = 'temp_unitid=1&pressure_unitid=3&wind_speed_unitid=6&rainfall_unitid=12';

type Env = Record<string, string | undefined>;

export function ecowittIngestionEnabled(env: Env = process.env): boolean {
  return env.ECOWITT_INGESTION_ENABLED === 'true';
}

export interface EcowittDevice {
  name: string;
  mac: string;
  latitude: number | null;
  longitude: number | null;
  /** Console / gateway firmware string, e.g. GW1100A_V2.3.1. Printable ASCII only, else null. */
  model: string | null;
}

export interface EcowittVerifyResult {
  valid: boolean;
  devices: EcowittDevice[];
  status?: number;
  emptyAccount?: boolean;
}

/** Devices asked for per page, and the most pages one check reads (250 devices). */
export const ECOWITT_PAGE_SIZE = 50;
export const ECOWITT_MAX_PAGES = 5;
/** One deadline for the whole key check (all pages), and the most bytes read from one answer. */
export const ECOWITT_TIMEOUT_MS = 10_000;
export const ECOWITT_MAX_BODY_BYTES = 1024 * 1024;

export function ecowittDeviceListUrl(applicationKey: string, apiKey: string, page = 1): string {
  return `${ECOWITT_DEVICE_LIST_URL}?application_key=${encodeURIComponent(applicationKey)}&api_key=${encodeURIComponent(apiKey)}` +
    `&limit=${ECOWITT_PAGE_SIZE}&page=${page}`;
}

export function ecowittRealTimeUrl(applicationKey: string, apiKey: string, mac: string): string {
  return `${ECOWITT_REAL_TIME_URL}?application_key=${encodeURIComponent(applicationKey)}&api_key=${encodeURIComponent(apiKey)}` +
    `&mac=${encodeURIComponent(mac)}&call_back=outdoor,pressure,wind,rainfall&${ECOWITT_METRIC_UNITS}`;
}

function finiteOrNull(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function printable(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return s.length > 0 && s.length <= max && /^[\x20-\x7e]+$/.test(s) ? s : null;
}

/** True only for the wrapper Ecowitt sends on success: an object with `code` 0 (number or "0"). */
function isSuccess(payload: unknown): payload is { code: unknown; data?: unknown } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const code = (payload as { code?: unknown }).code;
  return code === 0 || code === '0';
}

/**
 * The device list from a `device/list` answer, or null when the answer is not a
 * success. Devices without a MAC are kept (the picker shows them as not
 * connectable), with mac ''.
 */
export function parseEcowittDeviceList(payload: unknown): EcowittDevice[] | null {
  if (!isSuccess(payload)) return null;
  const data = payload.data;
  // An account with no device answers `data: []`.
  if (Array.isArray(data)) return data.length === 0 ? [] : null;
  if (!data || typeof data !== 'object') return null;
  const list = (data as { list?: unknown }).list;
  if (!Array.isArray(list)) return null;
  return list.map((raw) => {
    const d = (raw ?? {}) as Record<string, unknown>;
    const mac = typeof d.mac === 'string' ? d.mac.trim() : '';
    const lat = finiteOrNull(d.latitude);
    const lon = finiteOrNull(d.longitude);
    return {
      name: printable(d.name, 128) ?? (mac || 'Ecowitt device'),
      mac,
      latitude: lat !== null && Math.abs(lat) <= 90 ? lat : null,
      longitude: lon !== null && Math.abs(lon) <= 180 ? lon : null,
      model: printable(d.stationtype, 64),
    };
  });
}

export type EcowittFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; signal?: globalThis.AbortSignal; redirect?: 'error' }
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text?: () => Promise<string>;
  headers?: { get: (name: string) => string | null };
  body?: { getReader: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }>; cancel: () => Promise<unknown> } } | null;
}>;

/** The provider's total page count from a device/list answer (1 when absent or unusable). */
function totalPages(payload: unknown): number {
  const data = (payload as { data?: unknown } | null)?.data;
  const n = Number((data as { totalPage?: unknown } | null)?.totalPage);
  return Number.isSafeInteger(n) && n > 0 ? n : 1;
}

/**
 * Reads one answer as JSON with a byte cap: a declared length over the cap is
 * refused before reading, a streamed body is cancelled once past the cap, and a
 * whole-text body is measured before parsing. Throws on any failure.
 */
async function readCappedJson(res: Awaited<ReturnType<EcowittFetch>>, maxBytes: number): Promise<unknown> {
  const declared = Number(res.headers?.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error('answer too large');
  const reader = res.body?.getReader?.();
  if (reader) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value?.byteLength ?? 0;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('answer too large');
      }
      if (value) chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  if (typeof res.text === 'function') {
    const whole = await res.text();
    if (Buffer.byteLength(whole, 'utf8') > maxBytes) throw new Error('answer too large');
    return JSON.parse(whole);
  }
  // A test double with json() only: nothing to measure.
  return res.json();
}

/**
 * Check an owner's Ecowitt key pair by listing the devices on their account.
 * Same result shape as the Ambient check. Never logs or returns a key.
 */
export async function verifyEcowittKey(
  fetchFn: EcowittFetch,
  applicationKey: string,
  apiKey: string,
  options: { timeoutMs?: number; maxBytes?: number; maxPages?: number } = {},
): Promise<EcowittVerifyResult> {
  if (!applicationKey || !apiKey) return { valid: false, devices: [], status: 0 };
  const timeoutMs = options.timeoutMs ?? ECOWITT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? ECOWITT_MAX_BODY_BYTES;
  const maxPages = Math.min(options.maxPages ?? ECOWITT_MAX_PAGES, ECOWITT_MAX_PAGES);
  // One deadline for every page: a slow or stalled provider never holds the request past it.
  const controller = new globalThis.AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('timeout'));
    }, timeoutMs);
  });
  const devices: EcowittDevice[] = [];
  let status = 0;
  try {
    for (let page = 1; page <= maxPages; page += 1) {
      const read = (async () => {
        const res = await fetchFn(ecowittDeviceListUrl(applicationKey, apiKey, page), {
          method: 'GET', redirect: 'error', signal: controller.signal,
        });
        return { res, payload: res.ok ? await readCappedJson(res, maxBytes) : undefined };
      })();
      // Whichever settles first; the loser's rejection is handled so it never goes unobserved.
      read.catch(() => undefined);
      const { res, payload } = await Promise.race([read, deadline]);
      status = res.status;
      if (!res.ok) return { valid: false, devices: [], status };
      const list = parseEcowittDeviceList(payload);
      if (list === null) return { valid: false, devices: [], status };
      devices.push(...list);
      if (list.length === 0 || page >= totalPages(payload)) break;
    }
  } catch {
    // Timeout, abort, oversize or bad JSON. The error can carry the URL (the keys): dropped.
    return { valid: false, devices: [], status };
  } finally {
    clearTimeout(timer);
    deadline.catch(() => undefined);
  }
  if (devices.length === 0) return { valid: false, devices: [], status, emptyAccount: true };
  return { valid: true, devices, status };
}

/**
 * The newest usable outdoor measurement time (ms since the epoch) in a `device/real_time`
 * answer, or null when the answer is not a success or holds no usable time.
 * Ecowitt stamps every value with its own `time` (unix seconds, as a string).
 */
export function ecowittLatestObservationMs(payload: unknown, nowMs = Date.now()): number | null {
  if (!isSuccess(payload)) return null;
  const data = payload.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  // Match the collector's primary observation fields and units. A recent
  // console, indoor sensor or rain counter alone cannot establish reporting.
  const groups = data as Record<string, Record<string, Record<string, unknown>>>;
  const fields: Array<[string, string, string[]]> = [
    ['outdoor', 'temperature', ['°c', '°f']],
    ['outdoor', 'humidity', ['%']],
    ['pressure', 'relative', ['hpa', 'inhg', 'mmhg']],
    ['pressure', 'absolute', ['hpa', 'inhg', 'mmhg']],
    ['wind', 'wind_speed', ['m/s', 'mph']],
  ];
  let newest: number | null = null;
  for (const [group, name, units] of fields) {
    const field = groups[group]?.[name];
    if (typeof field?.unit !== 'string' || finiteOrNull(field.value) === null) continue;
    const unit = field.unit.trim().toLowerCase().replace('℃', '°c').replace('℉', '°f');
    const secs = finiteOrNull(field.time);
    if (units.includes(unit) && secs !== null && Number.isSafeInteger(secs) && secs > 0 && secs * 1000 <= nowMs) {
      newest = Math.max(newest ?? 0, secs * 1000);
    }
  }
  return newest;
}
