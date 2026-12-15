/**
 * Explicit opt-in on-chain daily temperature release materializer worker.
 * The main API never starts this worker, and weather-ipfs-archive stays
 * strictly read-only on PostgreSQL.
 */
import { Pool } from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createChainObservationsReader,
  materializeDailyReleasesOnce,
} from './services/weather-daily-release-materializer.js';
import type { TransactionRunner } from './services/temperature-history.js';

function poolTransactionRunner(pool: Pool): TransactionRunner {
  return async (callback) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await callback({
        execute: async (sql: string, params?: unknown[]) => {
          const res = await client.query(sql, params);
          return { rows: res.rows as Record<string, unknown>[] };
        },
      });
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback failure and rethrow original error.
      }
      throw error;
    } finally {
      client.release();
    }
  };
}

async function run(): Promise<void> {
  if (process.env.WRFCOIN_WEATHER_DAILY_RELEASE_ENABLED !== 'true') {
    console.log(JSON.stringify({ weatherDailyRelease: 'disabled' }));
    return;
  }
  const databaseUrl = process.env.DATABASE_URL;
  const nodeUrl = process.env.WRFCOIN_NODE_URL;
  const readerToken = process.env.WRFCOIN_READER_TOKEN;
  if (!databaseUrl || !nodeUrl || !readerToken) {
    throw new Error('Daily release configuration unavailable');
  }
  const reader = createChainObservationsReader(nodeUrl, readerToken);
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
  });
  const runner = poolTransactionRunner(pool);
  const stop = new AbortController();
  const onStop = () => stop.abort();
  process.once('SIGTERM', onStop);
  process.once('SIGINT', onStop);
  try {
    const once = process.argv.includes('--once');
    while (!stop.signal.aborted) {
      try {
        const summary = await materializeDailyReleasesOnce({ run: runner, reader });
        console.log(JSON.stringify({ weatherDailyRelease: summary }));
      } catch {
        console.error(JSON.stringify({ weatherDailyRelease: 'unavailable' }));
        if (once) {
          process.exitCode = 1;
          return;
        }
      }
      if (once) return;
      try {
        await delay(3_600_000, undefined, { signal: stop.signal });
      } catch {
        if (!stop.signal.aborted) throw new Error('Daily release timer unavailable');
      }
    }
  } finally {
    process.removeListener('SIGTERM', onStop);
    process.removeListener('SIGINT', onStop);
    await pool.end();
  }
}

run().catch(() => {
  // Never print query errors, tokens, connection strings, coordinates or owner addresses.
  console.error(JSON.stringify({ weatherDailyRelease: 'unavailable' }));
  process.exitCode = 1;
});
