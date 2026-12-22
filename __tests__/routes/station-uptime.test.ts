/**
 * Epic 21: public station uptime (GET /api/stations/:alias/uptime) and the hourly presence row the
 * compare-history sampler writes. Station ids and coordinates are synthetic.
 */
import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it, jest } from '@jest/globals';
import { createStationDetailRouter } from '../../server/routes/station-detail-routes.js';
import { newSamplerState, sampleStations } from '../../server/services/station-compare-history.js';
import {
  PRESENCE_UPSERT_SQL,
  UPTIME_COUNTS_SQL,
  readReportingGaps,
  readUptime,
  reportingGaps,
  uptimeBounds,
  uptimeFromRow,
} from '../../server/services/station-uptime.js';
import { stationAlias } from '../../server/utils/station-alias.js';

const NOW_S = 1_790_000_000;
const HOUR_MS = 3_600_000;

describe('reportingGaps', () => {
  const DAY0 = 1_789_948_800; // 00:00 UTC
  const hours = (count: number, seen: (hour: number, i: number) => boolean) =>
    Array.from({ length: count }, (_, i) => ({ hourS: DAY0 + i * 3600, seen: seen(i % 24, i) }));

  it('counts gaps, the longest one and the one still open, in any row order', () => {
    const silent = new Set([3, 4, 5, 9, 22, 23]);
    const r = reportingGaps(hours(24, (h) => !silent.has(h)).reverse());
    expect(r).toMatchObject({ status: 'ok', hoursSampled: 24, gapCount: 3, longestGapHours: 3, currentGapHours: 2 });
    expect(reportingGaps([])).toEqual({ status: 'no_samples' });
  });

  it('does not join gaps across an hour nobody checked', () => {
    const rows = hours(7, () => false).filter((_, i) => i !== 3);
    expect(reportingGaps(rows)).toMatchObject({ gapCount: 2, longestGapHours: 3, currentGapHours: 3 });
  });

  it('names the hours a station is usually silent, only with enough days and a station that otherwise reports', () => {
    const night = (h: number) => h < 9 || h > 11;
    expect(reportingGaps(hours(24 * 7, night))).toMatchObject({ usuallyQuietHoursUtc: [9, 10, 11] });
    expect(reportingGaps(hours(24 * 6, night))).toMatchObject({ usuallyQuietHoursUtc: [] });
    // One reading in four days is still "usually silent"; one in three is not.
    expect(reportingGaps(hours(24 * 8, (h, i) => h !== 9 || i < 48))).toMatchObject({ usuallyQuietHoursUtc: [9] });
    expect(reportingGaps(hours(24 * 8, (h, i) => h !== 9 || i < 72))).toMatchObject({ usuallyQuietHoursUtc: [] });
    // Mostly silent all day: no pattern to point at.
    expect(reportingGaps(hours(24 * 10, (_h, i) => i % 5 === 0))).toMatchObject({ usuallyQuietHoursUtc: [] });
  });

  it('reads one station over 30 whole-hour days', async () => {
    const query = jest.fn(async () => ({ rows: [{ hour_s: String(DAY0), reading_seen: true }, { hour_s: String(DAY0 + 3600), reading_seen: false }] }));
    const r = await readReportingGaps(query as any, 'PWS-TEST-A', NOW_S * 1000);
    expect(r).toMatchObject({ gapCount: 1, longestGapHours: 1, currentGapHours: 1 });
    const b = uptimeBounds(NOW_S * 1000);
    expect((query.mock.calls as any)[0][1]).toEqual(['PWS-TEST-A', b.start30, b.end]);
  });
});

describe('uptimeFromRow', () => {
  it('turns the counts row into 7- and 30-day windows', () => {
    expect(uptimeFromRow({ sampled_7: '150', seen_7: '140', sampled_30: '600', seen_30: '560' }).windows).toEqual([
      { days: 7, hoursSampled: 150, hoursWithReading: 140, hoursWithoutReading: 10, hoursNotSampled: 18 },
      { days: 30, hoursSampled: 600, hoursWithReading: 560, hoursWithoutReading: 40, hoursNotSampled: 120 },
    ]);
  });

  it('says no_samples with nothing stored, and never trusts counts past the window', () => {
    expect(uptimeFromRow(undefined).status).toBe('no_samples');
    expect(uptimeFromRow({ sampled_7: 0, seen_7: 0, sampled_30: 0, seen_30: 0 }).status).toBe('no_samples');
    const clamped = uptimeFromRow({ sampled_7: 9999, seen_7: 99999, sampled_30: -4, seen_30: 'x' });
    expect(clamped.windows[0]).toMatchObject({ hoursSampled: 168, hoursWithReading: 168, hoursNotSampled: 0 });
    expect(clamped.windows[1]).toMatchObject({ hoursSampled: 0, hoursWithReading: 0 });
  });

  it('bounds the windows on whole hours, current hour included', () => {
    const now = NOW_S * 1000 + 17 * 60_000;
    const b = uptimeBounds(now);
    const next = Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS;
    expect(b).toEqual({
      end: new Date(next).toISOString(),
      start7: new Date(next - 168 * HOUR_MS).toISOString(),
      start30: new Date(next - 720 * HOUR_MS).toISOString(),
    });
  });
});

describe('sampler: one presence row per station read', () => {
  const startMs = Math.floor((NOW_S * 1000) / HOUR_MS) * HOUR_MS + 10 * 60_000;
  const hourIso = new Date(startMs - 10 * 60_000).toISOString();

  function setup(readings: Record<string, number | 'down' | 'refused' | null>, failPresence = false, partial: string[] = [], crossHourOn: string[] = []) {
    let clock = startMs;
    const presence: unknown[][] = [];
    const sql: string[] = [];
    const query = jest.fn(async (text: string, params: unknown[] = []) => {
      sql.push(text);
      if (/FROM weather_stations/.test(text)) {
        return { rows: Object.keys(readings).map((station_id, i) => ({ station_id, latitude: 0.1 * i + 0.05, longitude: 0.25 })) };
      }
      if (/^INSERT INTO station_hourly_presence/.test(text)) {
        if (failPresence) throw new Error('relation "station_hourly_presence" does not exist');
        presence.push(params);
      }
      return { rows: [] };
    });
    const nowS = Math.floor(startMs / 1000);
    const latest = jest.fn(async (id: string) => {
      // A paced read that waits past the top of the hour.
      if (crossHourOn.includes(id)) clock = startMs + HOUR_MS;
      const r = readings[id];
      if (r === 'down') return { kind: 'unavailable' as const, reason: 'CORE4_UNREACHABLE' };
      if (r === 'refused') return { kind: 'rejected' as const, status: 404, payload: {} };
      const items = r === null ? [] : [{ observed_at: nowS - r, values: { temperature_c: 10, humidity_percent: 70 } }];
      return { kind: 'ok' as const, items, chainHeight: 100, fromHeight: 0, toHeight: 100, complete: !partial.includes(id) };
    });
    const nws = { latest: jest.fn(async () => ({ stationIdentifier: 'KAAA', observedAt: nowS - 600, temperatureC: 9, humidityPct: 72, barometricHpa: 1010 })) };
    return { presence, sql, deps: { query, chainTail: { latest, lastSeenMs: async () => null } as any, nws, now: () => clock, state: newSamplerState() } };
  }

  it('stores seen for a reading at most an hour old, not seen for an older or missing one, and nothing when the node did not answer', async () => {
    const s = setup({ fresh: 300, old: 2 * 3600, empty: null, down: 'down', refused: 'refused' });
    const counts = await sampleStations({ ...s.deps, uptime: true });
    expect(s.presence).toEqual([
      ['fresh', hourIso, true],
      ['old', hourIso, false],
      ['empty', hourIso, false],
    ]);
    expect(counts).toMatchObject({ presence: 3, presenceErrors: 0, stored: 1 });
    // Only the station id, the hour and one boolean: no coordinate, no reading value.
    expect(s.presence.every((row) => row.length === 3)).toBe(true);
    expect(s.sql.filter((q) => /station_hourly_presence/.test(q) && /^INSERT/.test(q))).toEqual(
      Array(3).fill(PRESENCE_UPSERT_SQL),
    );
  });

  it('a failing presence write (table not migrated) never costs the comparison its pass', async () => {
    const s = setup({ fresh: 300, other: 120 }, true);
    const counts = await sampleStations({ ...s.deps, uptime: true });
    expect(counts).toMatchObject({ stored: 2, presence: 0, presenceErrors: 2 });
  });

  it('a partial tail read is "not sampled" unless it already found a fresh reading', async () => {
    const s = setup({ freshPartial: 300, emptyPartial: null, oldPartial: 2 * 3600 }, false, ['freshPartial', 'emptyPartial', 'oldPartial']);
    const counts = await sampleStations({ ...s.deps, uptime: true });
    expect(s.presence).toEqual([['freshPartial', hourIso, true]]);
    expect(counts).toMatchObject({ presence: 1, presenceInconclusive: 2 });
  });

  it('a read that finishes in the next hour stores nothing for either hour', async () => {
    // 'late' is read last; its read crosses into the next hour. Its reading is fresh, but which hour it
    // belongs to is not certain, so no row is stored.
    const s = setup({ early: 300, late: 300 }, false, [], ['late']);
    const counts = await sampleStations({ ...s.deps, uptime: true });
    expect(s.presence).toEqual([['early', hourIso, true]]);
    expect(counts).toMatchObject({ presence: 1, presenceInconclusive: 1 });
  });

  it('writes nothing when uptime is off', async () => {
    const s = setup({ fresh: 300 });
    const counts = await sampleStations({ ...s.deps, uptime: false });
    expect(s.sql.some((q) => /station_hourly_presence/.test(q))).toBe(false);
    expect(counts).toMatchObject({ stored: 1, presence: 0 });
  });

  it('a later look in the same hour can turn not seen into seen, never the other way', () => {
    expect(PRESENCE_UPSERT_SQL).toMatch(/DO UPDATE SET reading_seen = station_hourly_presence\.reading_seen OR EXCLUDED\.reading_seen/);
  });
});

describe('GET /api/stations/:alias/uptime', () => {
  function app(enabled: boolean, counts: Record<string, unknown> | null = { sampled_7: 160, seen_7: 150, sampled_30: 700, seen_30: 650 }, authenticated = false) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const db = {
      execute: jest.fn(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (/weather_stations/.test(sql)) return { rows: [{ station_id: 'alice-backyard-ws' }] };
        if (sql === UPTIME_COUNTS_SQL) {
          if (counts === null) throw new Error('relation "station_hourly_presence" does not exist');
          return { rows: [counts] };
        }
        return { rows: [] };
      }),
    };
    const a = express();
    a.use('/api', createStationDetailRouter({
      db, now: () => NOW_S * 1000, uptimeEnabled: () => enabled, isAuthenticated: () => authenticated, readerToken: () => undefined,
    } as any));
    return { a, calls };
  }
  const alias = stationAlias('alice-backyard-ws');

  it('answers counts only, by alias, with no station id, timestamp or location', async () => {
    const { a, calls } = app(true);
    const res = await request(a).get(`/api/stations/${alias}/uptime`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      source: 'backend-sampler',
      windows: [
        { days: 7, hoursSampled: 160, hoursWithReading: 150, hoursWithoutReading: 10, hoursNotSampled: 8 },
        { days: 30, hoursSampled: 700, hoursWithReading: 650, hoursWithoutReading: 50, hoursNotSampled: 20 },
      ],
    });
    expect(Object.keys(res.body).sort()).toEqual(['note', 'source', 'status', 'windows']);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('alice-backyard-ws');
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T|latitude|longitude/);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    const read = calls.find((c) => c.sql === UPTIME_COUNTS_SQL)!;
    expect(read.params[0]).toBe('alice-backyard-ws');
  });

  it('is 404 with no counts read when switched off, and 404 for a raw id', async () => {
    const off = app(false);
    const res = await request(off.a).get(`/api/stations/${alias}/uptime`);
    expect(res.status).toBe(404);
    expect(off.calls.some((c) => c.sql === UPTIME_COUNTS_SQL)).toBe(false);
    expect((await request(app(true).a).get('/api/stations/alice-backyard-ws/uptime')).status).toBe(404);
  });

  it('takes no query string and no raw id, even from an operator or reader bearer', async () => {
    const anon = app(true);
    for (const q of ['?days=90', '?x=1', '?a']) {
      expect((await request(anon.a).get(`/api/stations/${alias}/uptime${q}`)).status).toBe(404);
    }
    const authed = app(true, undefined, true);
    expect((await request(authed.a).get('/api/stations/alice-backyard-ws/uptime')).status).toBe(404);
    expect(authed.calls.some((c) => c.sql === UPTIME_COUNTS_SQL)).toBe(false);
    expect((await request(authed.a).get(`/api/stations/${alias}/uptime`)).status).toBe(200);
  });

  it('keeps every field when the internal station id equals a response key', async () => {
    for (const id of ['status', 'windows', 'note', 'source', 'days']) {
      const db = {
        execute: jest.fn(async (sql: string) => {
          if (/weather_stations/.test(sql)) return { rows: [{ station_id: id }] };
          if (sql === UPTIME_COUNTS_SQL) return { rows: [{ sampled_7: 10, seen_7: 9, sampled_30: 10, seen_30: 9 }] };
          return { rows: [] };
        }),
      };
      const a = express();
      a.use('/api', createStationDetailRouter({ db, now: () => NOW_S * 1000, uptimeEnabled: () => true, isAuthenticated: () => false, readerToken: () => undefined } as any));
      const res = await request(a).get(`/api/stations/${stationAlias(id)}/uptime`);
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(['note', 'source', 'status', 'windows']);
      expect(res.body.status).toBe('ok');
      expect(res.body.windows[0]).toMatchObject({ days: 7, hoursSampled: 10, hoursWithReading: 9 });
    }
  });

  it('switched off, answers 404 before the station lookup, even when the database is down', async () => {
    const execute = jest.fn(async () => { throw new Error('connect ECONNREFUSED'); });
    const a = express();
    a.use('/api', createStationDetailRouter({ db: { execute }, now: () => NOW_S * 1000, uptimeEnabled: () => false, isAuthenticated: () => false, readerToken: () => undefined } as any));
    const res = await request(a).get(`/api/stations/${alias}/uptime`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'NOT_FOUND', message: 'not found' } });
    // Every variant Express routes to /uptime: letter case, trailing slash, HEAD.
    for (const path of [`/api/stations/${alias}/UPTIME`, `/api/stations/${alias}/Uptime/`, `/api/stations/${alias}/uptime/`]) {
      expect((await request(a).get(path)).status).toBe(404);
    }
    expect((await request(a).head(`/api/stations/${alias}/uptime`)).status).toBe(404);
    expect((await request(a).head(`/api/stations/${alias}/UPTIME`)).status).toBe(404);
    expect(execute).not.toHaveBeenCalled();
    // Switched on, the same database failure is the fixed 503 from the lookup, as for the other reads.
    const on = express();
    on.use('/api', createStationDetailRouter({ db: { execute }, now: () => NOW_S * 1000, uptimeEnabled: () => true, isAuthenticated: () => false, readerToken: () => undefined } as any));
    expect((await request(on).get(`/api/stations/${alias}/uptime`)).status).toBe(503);
  });

  it('answers the fixed 503 when the table is missing', async () => {
    const res = await request(app(true, null).a).get(`/api/stations/${alias}/uptime`);
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).not.toMatch(/relation|station_hourly_presence/);
  });
});

// The production switch itself, with no override: unset and anything but "true" is off for both the route and the sampler.
describe('STATION_UPTIME_ENABLED (no overrides)', () => {
  const saved = process.env.STATION_UPTIME_ENABLED;
  const setEnv = (value: string | undefined) => {
    if (value === undefined) delete process.env.STATION_UPTIME_ENABLED;
    else process.env.STATION_UPTIME_ENABLED = value;
  };
  afterAll(() => setEnv(saved));

  const startMs = Math.floor((NOW_S * 1000) / HOUR_MS) * HOUR_MS + 10 * 60_000;
  async function samplerWrites(): Promise<boolean> {
    const sql: string[] = [];
    const query = jest.fn(async (text: string) => {
      sql.push(text);
      if (/FROM weather_stations/.test(text)) return { rows: [{ station_id: 'alpha', latitude: 0.05, longitude: 0.25 }] };
      return { rows: [] };
    });
    const nowS = Math.floor(startMs / 1000);
    const latest = jest.fn(async () => ({ kind: 'ok' as const, items: [{ observed_at: nowS - 300, values: { temperature_c: 10 } }], chainHeight: 100, fromHeight: 0, toHeight: 100, complete: true }));
    const nws = { latest: jest.fn(async () => null) };
    // No `uptime` field: the sampler reads the environment.
    await sampleStations({ query, chainTail: { latest, lastSeenMs: async () => null } as any, nws, now: () => startMs, state: newSamplerState() });
    return sql.some((q) => /station_hourly_presence/.test(q));
  }
  async function routeStatus(): Promise<number> {
    const db = {
      execute: jest.fn(async (sql: string) => {
        if (/weather_stations/.test(sql)) return { rows: [{ station_id: 'alice-backyard-ws' }] };
        if (sql === UPTIME_COUNTS_SQL) return { rows: [{ sampled_7: 1, seen_7: 1, sampled_30: 1, seen_30: 1 }] };
        return { rows: [] };
      }),
    };
    const a = express();
    // No `uptimeEnabled` override: the route reads the environment.
    a.use('/api', createStationDetailRouter({ db, now: () => NOW_S * 1000, isAuthenticated: () => false, readerToken: () => undefined } as any));
    return (await request(a).get(`/api/stations/${stationAlias('alice-backyard-ws')}/uptime`)).status;
  }

  it.each([
    ['unset', undefined, false],
    ['"false"', 'false', false],
    ['"TRUE" (not exactly true)', 'TRUE', false],
    ['"1"', '1', false],
    ['"true"', 'true', true],
  ])('%s: route and sampler are %s', async (_label, value, on) => {
    setEnv(value);
    expect(await routeStatus()).toBe(on ? 200 : 404);
    expect(await samplerWrites()).toBe(on);
  });
});

// Migration 0050 against a real Postgres (CI's service; skipped without BACKFILL_TEST_PG_URL). The hour check
// must hold in any session time zone, including a half-hour one.
const PG_URL = process.env.BACKFILL_TEST_PG_URL;
(PG_URL ? describe : describe.skip)('migration 0050 hour check', () => {
  it('accepts a UTC hour and refuses anything finer, in a +05:30 session', async () => {
    const { Client } = require('pg');
    const { readFileSync } = require('node:fs');
    const schema = `uptime_tz_${process.pid}`;
    const client = new Client({ connectionString: PG_URL });
    await client.connect();
    try {
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET search_path TO ${schema}`);
      await client.query('SET TIME ZONE \'Asia/Kolkata\'');
      for (const stmt of readFileSync('drizzle/migrations/0050_station_hourly_presence.sql', 'utf8').split('--> statement-breakpoint')) {
        await client.query(stmt);
      }
      const insert = (hour: string) => client.query('INSERT INTO station_hourly_presence (station_id, sampled_hour, reading_seen) VALUES ($1, $2, true)', ['s', hour]);
      await expect(insert('2026-12-11T10:00:00Z')).resolves.toBeDefined();
      await expect(insert('2026-12-11T11:30:00Z')).rejects.toThrow(/check constraint/);
      await expect(insert('2026-12-11T12:00:00.5Z')).rejects.toThrow(/check constraint/);
      await expect(insert('2026-12-11T13:00:30Z')).rejects.toThrow(/check constraint/);

      // The real upsert and counts queries: several stations, rows on and just past each window edge.
      await client.query('DELETE FROM station_hourly_presence');
      const nowMs = Date.parse('2026-12-11T12:20:00Z');
      const H = 3_600_000;
      const hourAt = (hoursAgo: number) => new Date(Date.parse('2026-12-11T12:00:00Z') - hoursAgo * H).toISOString();
      const upsert = (station: string, hoursAgo: number, seen: boolean) => client.query(PRESENCE_UPSERT_SQL, [station, hourAt(hoursAgo), seen]);
      // Station A: current hour seen; 167 h ago (first hour of the 7-day window) not seen; 168 h ago (just
      // outside 7 days) seen; 719 h ago (first hour of 30 days) seen; 720 h ago (outside) seen; next hour seen.
      await upsert('A', 0, true);
      await upsert('A', 167, false);
      await upsert('A', 168, true);
      await upsert('A', 719, true);
      await upsert('A', 720, true);
      await upsert('A', -1, true);
      // Same hour again: not seen -> seen sticks; seen is never turned back.
      await upsert('A', 167, true);
      await upsert('A', 0, false);
      // Station B must not leak into A.
      for (let h = 0; h < 50; h += 1) await upsert('B', h, false);
      const q = (sql: string, params?: unknown[]) => client.query(sql, params ?? []);
      const a = await readUptime(q, 'A', nowMs);
      expect(a.windows).toEqual([
        { days: 7, hoursSampled: 2, hoursWithReading: 2, hoursWithoutReading: 0, hoursNotSampled: 166 },
        { days: 30, hoursSampled: 4, hoursWithReading: 4, hoursWithoutReading: 0, hoursNotSampled: 716 },
      ]);
      const b = await readUptime(q, 'B', nowMs);
      expect(b.windows[0]).toMatchObject({ hoursSampled: 50, hoursWithReading: 0, hoursWithoutReading: 50 });
      expect((await readUptime(q, 'nobody', nowMs)).status).toBe('no_samples');
      // The owner's gaps read the same rows, on the same window edges, in the same odd session time zone.
      expect(await readReportingGaps(q, 'A', nowMs)).toMatchObject({ status: 'ok', hoursSampled: 4, gapCount: 0 });
      expect(await readReportingGaps(q, 'B', nowMs)).toMatchObject({ hoursSampled: 50, gapCount: 1, longestGapHours: 50, currentGapHours: 50 });
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await client.end();
    }
  });
});
