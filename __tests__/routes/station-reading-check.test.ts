/**
 * "Is my station reading right?" (GET /api/stations/:alias/reading-check): private advice to the
 * station's owner. Rows here have the shape production gives: collector stations reach the backend
 * with humidity and dew point null and rain 0, and Postgres returns the epoch as a string.
 * Stations, wallets and weather are synthetic.
 */
import express from 'express';
import request from 'supertest';
import { describe, expect, it, jest } from '@jest/globals';
import { createStationOwnerInsightsRouter } from '../../server/routes/station-owner-insights-routes.js';
import { checkReadings, type ReadingCheckResult } from '../../server/services/station-reading-check.js';
import type { CompareSample } from '../../server/services/station-compare-history.js';
import { stationAlias } from '../../server/utils/station-alias.js';

const NOW_S = 1_790_000_000;
const STATION = 'synthetic-reading-check-0001';
const ALIAS = stationAlias(STATION) as string;
const OWNER = `0x${'11'.repeat(20)}`;
const OTHER = `0x${'22'.repeat(20)}`;

/** Newest-first chain items, one every 5 minutes. `temps[0]` is the OLDEST. */
function items(temps: Array<number | null>, over: (i: number) => Record<string, unknown> = () => ({})) {
  return temps.map((t, i) => ({
    commit_id: 'ab'.repeat(32), station_id: STATION, height: 1000 + i,
    observed_at: NOW_S - 60 - (temps.length - 1 - i) * 300,
    values: {
      temperature_c: t, humidity_percent: null, pressure_hpa: 992.4 + (i % 3) / 10,
      wind_speed_ms: 0.6, precipitation_mm: 0, dewpoint_c: null, ...over(i),
    },
    provenance_class: 'real', attestation: { approvals: 2, has_quorum: true },
  })).reverse();
}
const CALM = [-3.6, -3.6, -3.5, -3.8, -3.9, -3.8, -3.9, -4.0, -4.2, -4.6, -4.6, -4.4];

/** Hourly pairs, newest first; i = hours ago. */
function hourly(count: number, over: (i: number) => Partial<CompareSample> = () => ({})): CompareSample[] {
  return Array.from({ length: count }, (_, i) => ({
    observedAt: NOW_S - 600 - i * 3600,
    temperatureC: 6 + 4 * Math.sin(i / 4), humidityPct: null, pressureHpa: 990 + i / 10,
    nwsStation: 'KAAA', nwsTemperatureC: 5 + 4 * Math.sin(i / 4), nwsHumidityPct: 60 + (i % 24), nwsBarometricHpa: 1015 + i / 2,
    ...over(i),
  }));
}
function ok(r: ReadingCheckResult) {
  if (r.status !== 'ok') throw new Error(r.status);
  return r;
}
const kinds = (r: ReadingCheckResult) => ok(r).findings.map(f => f.kind);

describe('checkReadings: what it finds', () => {
  it('calm production-shaped readings: nothing found, and it says humidity and dew point were not checked', () => {
    const r = ok(checkReadings(items(CALM), hourly(48), NOW_S));
    expect(r.findings).toEqual([]);
    expect(r.readings).toBe(12);
    expect(r.checked).toEqual(['outdoor_sensor_silent', 'temperature_jump', 'pressure_jump', 'temperature_stuck', 'pressure_stuck']);
    expect(r.notChecked).toEqual([
      { check: 'dew_point', reason: 'not_reported' },
      { check: 'humidity_stuck', reason: 'not_reported' },
    ]);
  });

  it('outdoor sensor silent: pressure keeps coming, temperature stopped', () => {
    const r = ok(checkReadings(items([4, 4.1, null, null, null, null, null, null, null]), null, NOW_S));
    expect(r.findings).toEqual([expect.objectContaining({ kind: 'outdoor_sensor_silent', readings: 7, certainty: 'very_likely', to: NOW_S - 60, from: NOW_S - 60 - 6 * 300 })]);
  });

  it('outdoor sensor silent for the whole window is proved by this week\'s hourly history', () => {
    const silent = items(Array(12).fill(null));
    expect(kinds(checkReadings(silent, hourly(48), NOW_S))).toContain('outdoor_sensor_silent');
    // Never reported a temperature, or no history to know: no accusation.
    const never = ok(checkReadings(silent, hourly(48, () => ({ temperatureC: null })), NOW_S));
    expect(never.findings).toEqual([]);
    expect(never.notChecked).toContainEqual({ check: 'outdoor_sensor_silent', reason: 'not_reported' });
    expect(ok(checkReadings(silent, null, NOW_S)).notChecked).toContainEqual({ check: 'outdoor_sensor_silent', reason: 'no_hourly_history' });
  });

  it('dew point above the temperature, when a station does report dew point', () => {
    const r = ok(checkReadings(items(CALM, i => ({ dewpoint_c: i >= 8 ? 1 : -6 })), null, NOW_S));
    expect(r.findings).toEqual([expect.objectContaining({ kind: 'dew_point_above_temperature', readings: 4, largestExcessC: 5.6, certainty: 'very_likely' })]);
    expect(kinds(checkReadings(items(CALM, () => ({ dewpoint_c: -4 })), null, NOW_S))).toEqual([]);
  });

  it('a jump out and back in temperature (possible) and pressure (very likely)', () => {
    const t = ok(checkReadings(items([10, 10.1, 10.2, 31, 10.3, 10.2]), null, NOW_S));
    expect(t.findings).toEqual([expect.objectContaining({ kind: 'jump_and_back', variable: 'temperature_c', usual: 10.3, jumpedTo: 31, certainty: 'possible' })]);
    const p = ok(checkReadings(items(CALM, i => ({ pressure_hpa: i === 5 || i === 6 ? 960 : 992.4 })), null, NOW_S));
    expect(p.findings).toEqual([expect.objectContaining({ kind: 'jump_and_back', variable: 'pressure_hpa', usual: 992.4, jumpedTo: 960, certainty: 'very_likely' })]);
  });

  it('a stuck value while the reference moved', () => {
    const r = ok(checkReadings(items(Array(12).fill(12.3)), hourly(48, i => (i <= 9 ? { temperatureC: 12.3, nwsTemperatureC: 5 + i } : {})), NOW_S));
    expect(r.findings).toEqual([expect.objectContaining({ kind: 'stuck_value', variable: 'temperature_c', value: 12.3, hours: 9, referenceStation: 'KAAA', certainty: 'likely' })]);
    const h = ok(checkReadings(items(CALM), hourly(48, i => ({ humidityPct: 47, nwsHumidityPct: 40 + i * 3 })), NOW_S));
    expect(h.findings).toEqual([expect.objectContaining({ kind: 'stuck_value', variable: 'humidity_pct', value: 47 })]);
  });
});

describe('checkReadings: real weather it must not flag', () => {
  it('a cold front: 15 degrees down in ten minutes and staying there', () => {
    expect(kinds(checkReadings(items([24, 24.1, 23.9, 15, 9, 8.8, 8.7, 8.6]), hourly(48), NOW_S))).toEqual([]);
  });
  it('a squall: pressure up 5 hPa and wind, then back', () => {
    expect(kinds(checkReadings(items(CALM, i => ({ pressure_hpa: i === 5 ? 997.4 : 992.4, wind_speed_ms: i === 5 ? 28 : 3 })), hourly(48), NOW_S))).toEqual([]);
  });
  it('a hill or coast station that always differs from the NWS station', () => {
    expect(kinds(checkReadings(items(CALM), hourly(48, i => ({ temperatureC: -4 + Math.sin(i / 4), pressureHpa: 780 + i / 10 })), NOW_S))).toEqual([]);
  });
  it('melting snow held at 0, fog held at 99 %, a dry spell at the sensor floor', () => {
    expect(kinds(checkReadings(items(Array(12).fill(0)), hourly(48, () => ({ temperatureC: 0 })), NOW_S))).toEqual([]);
    for (const humidityPct of [99, 10]) {
      expect(kinds(checkReadings(items(CALM), hourly(48, i => ({ humidityPct, nwsHumidityPct: 40 + i })), NOW_S))).toEqual([]);
    }
  });
  it('a still, overcast night: our value holds and so does the reference', () => {
    expect(kinds(checkReadings(items(Array(12).fill(8)), hourly(48, () => ({ temperatureC: 8, nwsTemperatureC: 9 })), NOW_S))).toEqual([]);
  });
  it('a value that was stuck but has moved again in the newest reading', () => {
    const s = hourly(48, i => (i <= 9 ? { temperatureC: 12.3, nwsTemperatureC: 5 + i } : {}));
    expect(kinds(checkReadings(items([12.3, 12.3, 12.3, 12.9, 13.1]), s, NOW_S))).toEqual([]);
  });
  it('the reference moved only outside the unchanged hours', () => {
    const s = hourly(48, i => ({ temperatureC: i <= 9 ? 8 : 12, nwsTemperatureC: i <= 9 ? 9 : 20 }));
    expect(kinds(checkReadings(items(Array(12).fill(8)), s, NOW_S))).toEqual([]);
  });
});

describe('checkReadings: missing data', () => {
  it('no reading, an old reading or a future one: nothing to advise on', () => {
    expect(checkReadings([], hourly(48), NOW_S)).toEqual({ status: 'no_recent_reading' });
    expect(checkReadings(items(CALM), hourly(48), NOW_S + 3 * 3600)).toEqual({ status: 'no_recent_reading' });
    expect(checkReadings(items([5]), null, NOW_S - 3600)).toEqual({ status: 'no_recent_reading' });
  });
  it('a hole in the hourly history is not bridged into a stuck value', () => {
    const s = hourly(12, () => ({ temperatureC: 12.3 })).filter((_, i) => i < 3 || i > 7);
    const r = ok(checkReadings(items(Array(12).fill(12.3)), s, NOW_S));
    expect(r.findings).toEqual([]);
    expect(r.notChecked).toContainEqual({ check: 'temperature_stuck', reason: 'not_enough_readings' });
  });
  it('too few readings and no history: every check that could not run is listed', () => {
    const r = ok(checkReadings(items([5]), null, NOW_S));
    expect(r.checked).toEqual(['outdoor_sensor_silent']);
    expect(r.checked.length + r.notChecked.length).toBe(7);
  });
});

describe('GET /api/stations/:alias/reading-check', () => {
  const row = (i: number) => ({
    observed_at: String(NOW_S - 600 - i * 3600), temperature_c: 12.3, humidity_pct: null, pressure_hpa: 990 + i / 10,
    nws_station: 'KAAA', nws_temperature_c: 5 + i, nws_humidity_pct: 66, nws_barometric_hpa: 1009,
  });
  function app(over: { enabled?: boolean; history?: boolean; wallet?: string | null; tail?: any; failSamples?: boolean; limit?: number } = {}) {
    const sql: string[] = [];
    const db = { execute: jest.fn(async (text: string, params: unknown[] = []) => {
      sql.push(text);
      if (/owner_address/.test(text)) return { rows: [{ owner_address: OWNER }] };
      if (/FROM station_compare_samples/.test(text)) {
        if (over.failSamples) throw new Error(`relation missing for ${STATION}`);
        return { rows: Array.from({ length: 30 }, (_, i) => row(i)) };
      }
      return { rows: params[0] === ALIAS ? [{ station_id: STATION }] : [] };
    }) };
    const latest = jest.fn(async (_id: string) => over.tail ?? { kind: 'ok', items: items(Array(12).fill(12.3)), chainHeight: 1, fromHeight: 1, toHeight: 1, complete: true });
    const a = express();
    a.use('/api', createStationOwnerInsightsRouter({
      db, now: () => NOW_S * 1000, chainTail: { latest },
      walletOf: () => (over.wallet === undefined ? OWNER : over.wallet), isOperator: () => false,
      ...(over.enabled === undefined ? { readingCheckEnabled: () => true } : over.enabled ? {} : { readingCheckEnabled: () => false }),
      historyEnabled: () => over.history ?? true,
      limits: over.limit ? { readPerIp: over.limit } : undefined,
    }));
    return { a, db, sql, latest };
  }
  const path = `/api/stations/${ALIAS}/reading-check`;

  it('is off by default: 404 with no database and no node read', async () => {
    delete process.env.STATION_READING_CHECK_ENABLED;
    const { a, db, latest } = app({ enabled: true });
    expect((await request(a).get(path)).status).toBe(404);
    expect(db.execute).not.toHaveBeenCalled();
    expect(latest).not.toHaveBeenCalled();
  });

  it('gives the owner the advice, private, with no id, owner or coordinate', async () => {
    const { a, latest } = app();
    const r = await request(a).get(path);
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('private, no-store');
    expect(latest).toHaveBeenCalledWith(STATION);
    expect(r.body.findings).toEqual([expect.objectContaining({ kind: 'stuck_value', value: 12.3, hours: 29 })]);
    expect(r.body.source).toBe('core4+nws');
    const text = JSON.stringify(r.body);
    expect(text).not.toContain(STATION);
    expect(text).not.toContain(OWNER);
    expect(text).not.toMatch(/latitude|longitude|owner|wallet|commit/i);
  });

  it('refuses a visitor (401) and another wallet (403) before reading any reading', async () => {
    for (const [wallet, status] of [[null, 401], [OTHER, 403]] as const) {
      const { a, sql, latest } = app({ wallet });
      expect((await request(a).get(path)).status).toBe(status);
      expect(latest).not.toHaveBeenCalled();
      expect(sql.some(q => /station_compare_samples/.test(q))).toBe(false);
    }
  });

  it('is 404 for a raw station id and an unknown alias', async () => {
    const { a } = app();
    expect((await request(a).get(`/api/stations/${STATION}/reading-check`)).status).toBe(404);
    expect((await request(a).get('/api/stations/st_000000000000/reading-check')).status).toBe(404);
  });

  it('without hourly history (sampler off, or its table missing) the other checks still answer', async () => {
    const off = app({ history: false });
    const r1 = await request(off.a).get(path);
    expect(off.sql.some(q => /station_compare_samples/.test(q))).toBe(false);
    const r2 = await request(app({ failSamples: true }).a).get(path);
    for (const r of [r1, r2]) {
      expect(r.status).toBe(200);
      expect(r.body.source).toBe('core4');
      expect(r.body.notChecked).toContainEqual({ check: 'temperature_stuck', reason: 'no_hourly_history' });
      expect(JSON.stringify(r.body)).not.toContain(STATION);
    }
  });

  it.each([{ kind: 'unavailable', reason: 'CORE4_HTTP_500' }, { kind: 'mismatch' }, { kind: 'rejected', status: 429, payload: { id: STATION } }])(
    'says unavailable, not "nothing wrong", when the node gave no answer (%o)', async (tail) => {
      const r = await request(app({ tail }).a).get(path);
      expect(r.status).toBe(503);
      expect(r.body).toEqual({ error: { code: 'STATION_DATA_UNAVAILABLE', message: 'station data temporarily unavailable' } });
    });

  it('rate-limits per client', async () => {
    const { a } = app({ limit: 1 });
    await request(a).get(path);
    expect((await request(a).get(path)).status).toBe(429);
  });
});
