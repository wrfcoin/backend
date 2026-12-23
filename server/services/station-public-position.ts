/**
 * Is a station's position on the chain on the 0.1 degree grid?
 *
 * The archive notice promises owners that the public record shows their area to within 0.1 degree. The chain accepts finer
 * positions, and ordinary node reads round them, so a finer one cannot be seen there. The chain station sync reads the
 * exact list with the operator credential; it stores only this one true or false, never a position.
 *
 * No row, or an old one, means "not known", and that is treated like a finer position: no yes.
 */
import { toStorageGrid } from '../utils/coordinate-grid.js';

/** The sync runs every 10 minutes by default. */
export const POSITION_CHECK_MAX_AGE_SECONDS = 3600;

type Query = (sql: string, params?: any[]) => Promise<{ rows?: any[] }>;
export type PositionCheck = 'on-grid' | 'finer' | 'unknown';

export const UPSERT_POSITIONS_SQL = `INSERT INTO station_position_checks (station_id, on_grid, checked_at)
  SELECT s.id, s.on_grid, $3::bigint FROM unnest($1::text[], $2::boolean[]) AS s(id, on_grid)
  ON CONFLICT (station_id) DO UPDATE SET on_grid = EXCLUDED.on_grid, checked_at = EXCLUDED.checked_at`;
export const POSITION_SQL = 'SELECT on_grid, checked_at FROM station_position_checks WHERE station_id = $1';

export const isOnPublicGrid = (latitude: number, longitude: number): boolean =>
  toStorageGrid(latitude) === latitude && toStorageGrid(longitude) === longitude;

export async function recordPositionChecks(
  query: Query, entries: readonly { station_id: string; latitude: number; longitude: number }[], now: number,
): Promise<void> {
  if (entries.length === 0) return;
  await query(UPSERT_POSITIONS_SQL, [entries.map((e) => e.station_id), entries.map((e) => isOnPublicGrid(e.latitude, e.longitude)), now]);
}

export async function readPositionCheck(query: Query, stationId: string, now: number): Promise<PositionCheck> {
  const row = (await query(POSITION_SQL, [stationId])).rows?.[0];
  if (!row || !(Number(row.checked_at) >= now - POSITION_CHECK_MAX_AGE_SECONDS)) return 'unknown';
  return row.on_grid === true ? 'on-grid' : 'finer';
}
