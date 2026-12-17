/**
 * The storage grid for station and device positions (owner ruling 2026-10-01,
 * frontend#437; W21 after backend#1401): no writer persists a position finer
 * than 0.1 degree, matching mobile collect, self-service registration and the
 * anonymous projections (anonymous-projection.js). Callers validate the raw
 * range first, then store, hash or evaluate only the gridded value.
 */

const STORAGE_COORDINATE_DECIMALS = 1;

/**
 * A finite number at 0.1 degree; -0 becomes 0, so a value just below zero is
 * never stored as "-0". Same formula as toRegistrationGrid (backend#1401).
 */
function toStorageGrid(value) {
  const factor = 10 ** STORAGE_COORDINATE_DECIMALS;
  return Math.round(value * factor) / factor + 0;
}

/** A registered mobile cell centre (integer tenths of a degree) in degrees. */
function cellCentreDegrees(tenths) {
  return Number(tenths) / 10 + 0;
}

/**
 * SQL for a stored coordinate column on the 0.1 degree grid, as double
 * precision: the same rule as toStorageGrid (half rounds up), evaluated in
 * exact numeric arithmetic. Any filter, distance or sort that decides WHICH
 * rows a caller sees uses this, not the stored column, so the selection has
 * the same 0.1 degree precision as the rows it returns.
 * `column` is a trusted SQL identifier (a literal in the caller), never input.
 */
function storageGridSql(column) {
  if (typeof column !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(column)) {
    throw new Error('storageGridSql: column must be a plain SQL identifier');
  }
  return `(floor(${column}::numeric * 10 + 0.5) / 10)::double precision`;
}

module.exports = {
  STORAGE_COORDINATE_DECIMALS,
  toStorageGrid,
  storageGridSql,
  cellCentreDegrees,
};
