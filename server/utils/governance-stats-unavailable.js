'use strict';

/**
 * Governance statistics come only from the database. While it is unavailable
 * the answer says so, in the same shape the proposal routes use. It never
 * substitutes placeholder counts or proposals.
 */
function sendStatsUnavailable(res) {
  return res.status(503).json({
    success: false,
    error: 'Database temporarily unavailable',
    code: 'DATABASE_UNAVAILABLE',
    retryAfter: 30,
  });
}

module.exports = { sendStatsUnavailable };
