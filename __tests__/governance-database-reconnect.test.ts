/**
 * Governance must not stay disconnected forever when it starts before
 * Postgres, and must never answer statistics with invented figures.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import express from 'express';
import request from 'supertest';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { startDatabaseReconnect } = require('../server/utils/database-reconnect');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { sendStatsUnavailable } = require('../server/utils/governance-stats-unavailable');

type Callback = (err: Error | null, client?: unknown, release?: () => void) => void;

function harness(outcomes: Array<'fail' | 'ok'>) {
  const timers: Array<{ fn: () => void; wait: number }> = [];
  const released: number[] = [];
  let calls = 0;
  const pool = {
    connect(cb: Callback) {
      const outcome = outcomes[Math.min(calls, outcomes.length - 1)];
      calls += 1;
      if (outcome === 'fail') cb(new Error('connect ECONNREFUSED'));
      else cb(null, {}, () => released.push(calls));
    },
  };
  const events: string[] = [];
  const logger = { warn: jest.fn(), info: jest.fn() };
  const handle = startDatabaseReconnect({
    pool,
    logger,
    onConnected: () => events.push('connected'),
    onUnavailable: () => events.push('unavailable'),
    initialDelayMs: 1000,
    maxDelayMs: 4000,
    setTimer: (fn: () => void, wait: number) => {
      timers.push({ fn, wait });
      return timers.length;
    },
    clearTimer: () => undefined,
  });
  const runNext = () => {
    const next = timers.shift();
    if (!next) throw new Error('no attempt scheduled');
    next.fn();
    return next.wait;
  };
  return { handle, runNext, timers, events, released, logger, get calls() { return calls; } };
}

describe('governance database reconnect', () => {
  it('keeps retrying with capped backoff until Postgres accepts a connection', () => {
    const h = harness(['fail', 'fail', 'fail', 'fail', 'ok']);
    const waits = [h.runNext(), h.runNext(), h.runNext(), h.runNext(), h.runNext()];
    expect(waits).toEqual([1000, 1000, 2000, 4000, 4000]);
    expect(h.events).toEqual(['unavailable', 'unavailable', 'unavailable', 'unavailable', 'connected']);
    expect(h.released).toHaveLength(1);
    // Connected: nothing further is scheduled.
    expect(h.timers).toHaveLength(0);
  });

  it('connects on the first attempt when Postgres is already ready', () => {
    const h = harness(['ok']);
    expect(h.runNext()).toBe(1000);
    expect(h.events).toEqual(['connected']);
    expect(h.timers).toHaveLength(0);
  });

  it('stops retrying after stop()', () => {
    const h = harness(['fail']);
    h.runNext();
    expect(h.timers).toHaveLength(1);
    h.handle.stop();
    h.runNext();
    expect(h.calls).toBe(1);
  });

  it('does not log connection details to clients, only to the logger', () => {
    const h = harness(['fail', 'ok']);
    h.runNext();
    expect(h.logger.warn).toHaveBeenCalledWith(
      'Database connection test failed, retrying',
      expect.objectContaining({ retryInMs: 1000 }),
    );
  });
});

describe('governance stats while the database is unavailable', () => {
  it('answers 503 DATABASE_UNAVAILABLE with no counts or proposals', async () => {
    const app = express();
    app.get('/api/governance/stats', (_req, res) => sendStatsUnavailable(res));
    const res = await request(app).get('/api/governance/stats');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      success: false,
      error: 'Database temporarily unavailable',
      code: 'DATABASE_UNAVAILABLE',
      retryAfter: 30,
    });
    expect(res.body).not.toHaveProperty('stats');
  });

  it('is what the governance server uses, and the old placeholder figures are gone', () => {
    const source = readFileSync(join(__dirname, '../server/governance_server.js'), 'utf8');
    expect(source).toContain('return sendStatsUnavailable(res);');
    expect(source).toContain('startDatabaseReconnect({');
    expect(source).not.toMatch(/total_proposals:\s*42/);
    expect(source).not.toContain('Weather Data Validation Upgrade');
    expect(source).not.toContain("mode: 'mock-mode'");
  });
});
