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
import {
  resolveDailyReleaseWriter,
  type TransactionRunner,
} from './services/temperature-history.js';

// Dedicated Postgres advisory lock key for weather-daily-release-worker so two
// concurrent worker instances can never overlap scan/write passes.
const DAILY_RELEASE_WORKER_LOCK_ID = 77410051;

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
  const writer = resolveDailyReleaseWriter(process.env);
  if (writer !== 'onchain') {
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
    max: 3,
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
      let lockClient: Awaited<ReturnType<Pool['connect']>> | null = null;
      let acquired = false;
      try {
        lockClient = await pool.connect();
        const lockRes = await lockClient.query(
          'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
          [DAILY_RELEASE_WORKER_LOCK_ID],
        );
        acquired = lockRes.rows[0]?.acquired === true;
        if (!acquired) {
          console.log(JSON.stringify({ weatherDailyRelease: 'busy' }));
        } else {
          const summary = await materializeDailyReleasesOnce({ run: runner, reader });
          console.log(JSON.stringify({ weatherDailyRelease: summary }));
        }
      } catch {
        console.error(JSON.stringify({ weatherDailyRelease: 'unavailable' }));
        if (once) {
          process.exitCode = 1;
          return;
        }
      } finally {
        if (lockClient) {
          if (acquired) {
            try {
              await lockClient.query('SELECT pg_advisory_unlock($1::bigint)', [DAILY_RELEASE_WORKER_LOCK_ID]);
            } catch {
              // Connection teardown releases session advisory locks automatically.
            }
          }
          lockClient.release();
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
