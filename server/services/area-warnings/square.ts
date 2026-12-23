/** A 0.1 degree square, named by its centre. A finer position is refused, never rounded here: it must not be sent. */
export interface Square { lat: number; lon: number }

const COORD_RE = /^-?\d{1,3}(\.\d)?$/;

export const isStorageGrid = (s: Square) =>
  [s.lat, s.lon].every(v => Number.isFinite(v) && COORD_RE.test(String(v))) && Math.abs(s.lat) <= 90 && Math.abs(s.lon) <= 180;

/** "46.8,-92.1" (at most one decimal each) or null. */
export function parseSquare(raw: unknown): Square | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split(',');
  if (parts.length !== 2 || !parts.every(p => COORD_RE.test(p))) return null;
  const s = { lat: Number(parts[0]) + 0, lon: Number(parts[1]) + 0 };
  return isStorageGrid(s) ? s : null;
}
export const tenths = (v: number) => Math.round(v * 10) + 0;
export const squareName = (s: Square) => `${s.lat.toFixed(1)},${s.lon.toFixed(1)}`;
