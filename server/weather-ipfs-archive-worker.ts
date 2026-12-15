/** Explicit opt-in entrypoint; the main API never starts this worker. */
import type http from 'node:http';
import { Pool } from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { StorageProvidersClient } from './services/storage-providers-client.js';
import {
  archiveWeatherDay,
  initialArchiveMetricsSnapshot,
  parseArchiveMetricsPort,
  runArchiveSweep,
  startArchiveMetricsServer,
} from './services/weather-ipfs-archive.js';

async function run(): Promise<void> {
  if (process.env.WRFCOIN_WEATHER_ARCHIVE_ENABLED !== 'true') {
    console.log(JSON.stringify({ weatherArchive: 'disabled' }));
    return;
  }
  const directory = process.env.WRFCOIN_WEATHER_ARCHIVE_DIR;
  if (!directory || !process.env.DATABASE_URL) throw new Error('Archive configuration unavailable');
  const metricsPort = parseArchiveMetricsPort(process.env.WRFCOIN_WEATHER_ARCHIVE_METRICS_PORT);
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL, max: 1,
    connectionTimeoutMillis: 5_000, statement_timeout: 5_000,
    options: '-c default_transaction_read_only=on',
  });
  const storage = new StorageProvidersClient();
  const stop = new AbortController();
  const onStop = () => stop.abort();
  process.once('SIGTERM', onStop);
  process.once('SIGINT', onStop);
  let metricsServer: http.Server | undefined;
  let snapshot = initialArchiveMetricsSnapshot();
  try {
    const day = process.argv[2];
    if (day) {
      const receipt = await archiveWeatherDay(pool, storage, directory, day);
      console.log(JSON.stringify({ day: receipt.day, cid: receipt.cid, status: 'archived' }));
      return;
    }
    if (metricsPort !== null) {
      metricsServer = await startArchiveMetricsServer(metricsPort, () => snapshot);
    }
    while (!stop.signal.aborted) {
      const outcome = await runArchiveSweep(pool, storage, directory, snapshot);
      snapshot = outcome.snapshot;
      if (outcome.results !== undefined) {
        console.log(JSON.stringify({ weatherArchive: outcome.results }));
      } else {
        console.error(JSON.stringify({ weatherArchive: 'unavailable' }));
      }
      try { await delay(3_600_000, undefined, { signal: stop.signal }); }
      catch { if (!stop.signal.aborted) throw new Error('Archive timer unavailable'); }
    }
  } finally {
    process.removeListener('SIGTERM', onStop);
    process.removeListener('SIGINT', onStop);
    if (metricsServer) {
      metricsServer.closeAllConnections?.();
      await new Promise<void>(resolve => metricsServer?.close(() => resolve()));
    }
    await pool.end();
  }
}

run().catch(() => {
  // Never print query errors, connection strings, payloads or upstream details.
  console.error(JSON.stringify({ weatherArchive: 'unavailable' }));
  process.exitCode = 1;
});
