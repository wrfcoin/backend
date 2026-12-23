/**
 * Does a station's record on the chain show no more than its 0.1 degree area?
 *
 * The archive notice promises owners that the public record shows their area to within 0.1 degree. The chain accepts finer
 * positions, and an exact elevation, which narrows the area down. Ordinary node reads round or hide both. The chain station sync reads the
 * exact list with the operator credential; it stores only this one true or false (`on_grid`), never a position.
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

export interface ChainPosition {
  latitude: number;
  longitude: number;
  elevation_meters?: number | null;
}

/** `null` is the node's "no elevation". A missing field is not known, so it does not count as none. */
export const showsOnlyItsArea = (p: ChainPosition): boolean =>
  toStorageGrid(p.latitude) === p.latitude && toStorageGrid(p.longitude) === p.longitude && p.elevation_meters === null;

export async function recordPositionChecks(
  query: Query, entries: readonly (ChainPosition & { station_id: string })[], now: number,
): Promise<void> {
  if (entries.length === 0) return;
  await query(UPSERT_POSITIONS_SQL, [entries.map((e) => e.station_id), entries.map(showsOnlyItsArea), now]);
}

export async function readPositionCheck(query: Query, stationId: string, now: number): Promise<PositionCheck> {
  const row = (await query(POSITION_SQL, [stationId])).rows?.[0];
  if (!row || !(Number(row.checked_at) >= now - POSITION_CHECK_MAX_AGE_SECONDS)) return 'unknown';
  return row.on_grid === true ? 'on-grid' : 'finer';
}
