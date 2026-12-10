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

export function ecowittDeviceListUrl(applicationKey: string, apiKey: string): string {
  return `${ECOWITT_DEVICE_LIST_URL}?application_key=${encodeURIComponent(applicationKey)}&api_key=${encodeURIComponent(apiKey)}&limit=50&page=1`;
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
  init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal; redirect?: 'error' }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/**
 * Check an owner's Ecowitt key pair by listing the devices on their account.
 * Same result shape as the Ambient check. Never logs or returns a key.
 */
export async function verifyEcowittKey(
  fetchFn: EcowittFetch,
  applicationKey: string,
  apiKey: string,
): Promise<EcowittVerifyResult> {
  if (!applicationKey || !apiKey) return { valid: false, devices: [], status: 0 };
  let res: Awaited<ReturnType<EcowittFetch>>;
  try {
    res = await fetchFn(ecowittDeviceListUrl(applicationKey, apiKey), { method: 'GET', redirect: 'error' });
  } catch {
    // The error can carry the URL, which carries the keys: dropped.
    return { valid: false, devices: [], status: 0 };
  }
  if (!res.ok) return { valid: false, devices: [], status: res.status };
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    return { valid: false, devices: [], status: res.status };
  }
  const devices = parseEcowittDeviceList(payload);
  if (devices === null) return { valid: false, devices: [], status: res.status };
  if (devices.length === 0) return { valid: false, devices: [], status: res.status, emptyAccount: true };
  return { valid: true, devices, status: res.status };
}

/**
 * The newest observation time (ms since the epoch) in a `device/real_time`
 * answer, or null when the answer is not a success or holds no usable time.
 * Ecowitt stamps every value with its own `time` (unix seconds, as a string).
 */
export function ecowittLatestObservationMs(payload: unknown): number | null {
  if (!isSuccess(payload)) return null;
  const data = payload.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  let newest: number | null = null;
  const visit = (node: unknown, depth: number): void => {
    if (!node || typeof node !== 'object' || depth > 3) return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'time') {
        const secs = finiteOrNull(value);
        if (secs !== null && secs > 0) newest = Math.max(newest ?? 0, secs * 1000);
      } else {
        visit(value, depth + 1);
      }
    }
  };
  visit(data, 0);
  return newest;
}
