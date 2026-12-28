/**
 * Official U.S. National Weather Service alerts for one 0.1 degree square.
 *
 * Source: https://api.weather.gov (free, no key, public domain; it asks for a User-Agent). Alerts are read at
 * the CENTRE of the square, so a small storm warning that only touches its edge can be missed: callers say so.
 *
 * An empty answer is only "no warning" after /points has confirmed the NWS covers the square. Anything
 * unexpected is an error, never an all-clear.
 */
import { isStorageGrid, type Square } from './square.js';

export type Hazard = 'rain' | 'heat' | 'wind';
export const HAZARDS: readonly Hazard[] = ['rain', 'heat', 'wind'];

export interface OfficialWarning {
  id: string;
  /** Stable while the NWS updates one event: its VTEC event number, else the id. */
  key: string;
  /** Ids of earlier messages this one replaces. */
  replaces: string[];
  event: string; hazard: Hazard; headline: string; office: string; severity: string;
  startsAt: string | null; endsAt: string;
}
export type WarningRead = { covered: false } | { covered: true; warnings: OfficialWarning[] };

/** Event name -> hazard. Marine, coastal, cold and winter products are left out on purpose. */
const EVENTS: Array<[Hazard, RegExp]> = [
  ['rain', /^(flash flood|areal flood|flood) (warning|watch|advisory|statement)$|^hydrologic outlook$/i],
  ['heat', /^(extreme|excessive) heat (warning|watch)$|^heat advisory$/i],
  ['wind', /^(tornado|severe thunderstorm|high wind|extreme wind|tropical storm|hurricane|dust storm|snow squall) (warning|watch)$|^(wind|lake wind) advisory$/i],
];
export const hazardOf = (event: string): Hazard | null => EVENTS.find(([, re]) => re.test(event.trim()))?.[0] ?? null;

const API = 'https://api.weather.gov';
/** The public page for the square's centre: the official text, times and advice. */
export const officialUrl = (s: Square) => `https://forecast.weather.gov/MapClick.php?lat=${s.lat.toFixed(1)}&lon=${s.lon.toFixed(1)}`;

// Date.parse alone accepts numeric strings and normalizes impossible calendar days.
function isWarningTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  return new Date(match[1] + 'T00:00:00Z').toISOString().slice(0, 10) === match[1];
}

const time = (v: unknown) => (isWarningTime(v) ? new Date(v).toISOString() : null);
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** "/O.CON.KXXX.FF.W.0012.…/" -> office, phenomenon, significance and event number, which updates share. */
function vtecKey(p: any): string | null {
  const m = /\/O\.[A-Z]{3}\.([A-Z]{4})\.([A-Z]{2})\.([A-Z])\.(\d{4})\./.exec(String(p?.parameters?.VTEC?.[0] ?? ''));
  return m ? `vtec:${m[1]}.${m[2]}.${m[3]}.${m[4]}` : null;
}

/** null = an alert we do not send (other hazard, test, cancelled, over). A malformed one we would send throws. */
export function parseWarning(feature: any, nowMs: number): OfficialWarning | null {
  const p = feature?.properties;
  if (!p || typeof p.event !== 'string' || !p.event.trim()) throw new Error('unexpected alert shape');
  const hazard = hazardOf(p.event);
  if (!hazard || ['Exercise', 'System', 'Test', 'Draft'].includes(p.status)) return null;
  // Unexpected metadata on a supported event cannot certify an empty list.
  if (p.status !== 'Actual') throw new Error('unexpected alert status');
  if (['Cancel', 'Ack', 'Error'].includes(p.messageType)) return null;
  if (p.messageType !== 'Alert' && p.messageType !== 'Update') throw new Error('unexpected message type');
  const id = text(p.id, 256);
  // Only a missing end may fall back to the message expiry.
  const endsAt = time(p.ends ?? p.expires);
  if (!id || !endsAt) throw new Error('unexpected alert shape');
  if (Date.parse(endsAt) <= nowMs) return null;
  return {
    id, key: vtecKey(p) ?? id, hazard, event: text(p.event, 80), office: text(p.senderName, 80),
    headline: text(p.headline, 300) || text(p.event, 80), severity: text(p.severity, 20), startsAt: time(p.onset) ?? time(p.effective), endsAt,
    replaces: (Array.isArray(p.references) ? p.references : []).map((r: any) => text(r?.identifier, 256)).filter(Boolean).slice(0, 50),
  };
}

type FetchLike = (url: string, init: { headers: Record<string, string>; signal: globalThis.AbortSignal; redirect: 'error' }) => Promise<{ status: number; json(): Promise<any> }>;
export type ReadWarnings = (square: Square) => Promise<WarningRead>;

const COVERAGE_TTL_MS = 24 * 3600_000;
const MAX_REMEMBERED = 5000;

export function createWarningReader(deps: { fetchImpl?: FetchLike; now?: () => number } = {}): ReadWarnings {
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? Date.now;
  const coverage = new Map<string, { until: number; covered: boolean }>();
  const get = (path: string) => fetchImpl(`${API}${path}`, {
    redirect: 'error', signal: globalThis.AbortSignal.timeout(10_000),
    headers: { 'User-Agent': 'WRFCoin area warnings (https://wrfcoin.com)', Accept: 'application/geo+json' },
  });
  return async square => {
    if (!isStorageGrid(square)) throw new Error('not a 0.1 degree square');
    const point = `${square.lat.toFixed(1)},${square.lon.toFixed(1)}`;
    let known = coverage.get(point);
    if (!known || known.until <= now()) {
      // The NWS writes points without trailing zeros and redirects any other form.
      const r = await get(`/points/${square.lat},${square.lon}`);
      if (r.status !== 200 && r.status !== 404) throw new Error('NWS unavailable');
      known = { until: now() + COVERAGE_TTL_MS, covered: r.status === 200 };
      if (coverage.size >= MAX_REMEMBERED) coverage.clear();
      coverage.set(point, known);
    }
    if (!known.covered) return { covered: false };
    const r = await get(`/alerts/active?point=${point}`);
    if (r.status !== 200) throw new Error('NWS unavailable');
    const body = await r.json();
    if (!Array.isArray(body?.features) || body.pagination?.next) throw new Error('unexpected alert shape');
    const byKey = new Map<string, OfficialWarning>();
    for (const f of body.features) {
      const w = parseWarning(f, now());
      if (w && !byKey.has(w.key)) byKey.set(w.key, w);
    }
    return { covered: true, warnings: [...byKey.values()] };
  };
}
