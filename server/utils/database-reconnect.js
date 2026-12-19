'use strict';

/**
 * Keep testing a pg pool until it accepts a connection, with capped
 * exponential backoff. A service that starts before Postgres is ready must
 * not stay disconnected for its whole lifetime.
 *
 * `onConnected` runs once, after the first successful connection.
 * `onUnavailable` runs after every failed attempt. Error details go only to
 * the logger, never to clients.
 */
function startDatabaseReconnect({
  pool,
  onConnected,
  onUnavailable,
  logger,
  initialDelayMs = 1000,
  maxDelayMs = 30000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let delay = initialDelayMs;
  let stopped = false;
  let timer = null;

  const schedule = (wait) => {
    timer = setTimer(attempt, wait);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  function attempt() {
    timer = null;
    if (stopped) return;
    pool.connect((err, _client, release) => {
      if (stopped) {
        if (!err && typeof release === 'function') release();
        return;
      }
      if (err) {
        onUnavailable();
        logger.warn('Database connection test failed, retrying', {
          error: err.message,
          retryInMs: delay,
        });
        const wait = delay;
        delay = Math.min(delay * 2, maxDelayMs);
        schedule(wait);
        return;
      }
      release();
      logger.info('Database connection established successfully');
      onConnected();
    });
  }

  schedule(initialDelayMs);

  return {
    stop() {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
}

module.exports = { startDatabaseReconnect };
