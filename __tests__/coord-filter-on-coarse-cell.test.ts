/**
 * Which rows a caller sees is decided on the 0.1 degree grid, never on a
 * stored position, so the answer has the same precision as the coarse rows it
 * returns: it depends only on the cells involved.
 *
 * Covered: the region export (anonymous) and the leaderboard `near` filter.
 * The fake database below evaluates the distance the way the SQL it is handed
 * says to (on the grid expression, or on the stored column), so the sweep
 * tests fail if the query goes back to the stored column. All coordinates are
 * made up.
 */
import * as http from 'http';
import * as querystring from 'querystring';
import * as url from 'url';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, beforeEach } from '@jest/globals';

/* eslint-disable @typescript-eslint/no-var-requires */
const { handleWeatherExportRequest, resetWeatherExportRateLimiter } = require('../server/routes/export-routes');
const { createWeatherLeaderboardRouter } = require('../server/routes/weather-leaderboard-routes');
const { parseNear } = require('../server/routes/leaderboard-regions');
const { storageGridSql, toStorageGrid } = require('../server/utils/coordinate-grid');
const { stationAlias } = require('../server/utils/station-alias');
/* eslint-enable @typescript-eslint/no-var-requires */

const OPERATOR = 'test-operator-coarse-cell-0123456789abcdef';
process.env.WRFCOIN_OPERATOR_TOKEN = OPERATOR;

const GRID_LAT = storageGridSql('latitude');
const GRID_LON = storageGridSql('longitude');

// One made-up station, deliberately off the grid, and its raw id.
const STATION = { id: 'made-up-station-raw-id', latitude: 10.1234, longitude: -20.4321 };

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const c =
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(rad(lon2) - rad(lon1)) +
    Math.sin(rad(lat1)) * Math.sin(rad(lat2));
  return 6371 * Math.acos(Math.min(1, Math.max(-1, c)));
}

/** The export's region query, evaluated as its SQL text says. */
function regionDb(calls: Array<{ sql: string; params: unknown[] }>) {
  return async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    const [lat, lon, , , radiusKm, , offset] = params as number[];
    if (offset > 0) return { rows: [] };
    const onGrid = sql.includes(GRID_LAT) && sql.includes(GRID_LON);
    const rowLat = onGrid ? toStorageGrid(STATION.latitude) : STATION.latitude;
    const rowLon = onGrid ? toStorageGrid(STATION.longitude) : STATION.longitude;
    const distance = haversineKm(lat, lon, rowLat, rowLon);
    if (distance > radiusKm) return { rows: [] };
    return {
      rows: [{
        station_id: STATION.id,
        submitted_at: '2026-01-01T00:00:00.000Z',
        temperature: 11.5,
        pressure: 1010,
        humidity: 50,
        quality_score: 90,
        reward_amount: 3,
        source: 'test',
        latitude: STATION.latitude,
        longitude: STATION.longitude,
        distance_km: distance,
      }],
    };
  };
}

function exportServer(executeQuery: unknown): http.Server {
  return http.createServer(async (req, res) => {
    const parsed = url.parse(req.url || '');
    const handled = await handleWeatherExportRequest({
      path: parsed.pathname || '/',
      method: req.method,
      query: querystring.parse(parsed.query || ''),
      req,
      res,
      executeQuery,
    });
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
}

const RANGE = 'from=2026-01-01T00:00:00.000Z&to=2026-01-02T00:00:00.000Z';
const regionUrl = (lat: number, lon: number, format = 'json') =>
  `/api/v1/export/region?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&radius_km=25&${RANGE}&format=${format}`;

describe('storageGridSql', () => {
  it('is the toStorageGrid rule, in SQL, on a plain identifier only', () => {
    expect(storageGridSql('latitude')).toBe('(floor(latitude::numeric * 10 + 0.5) / 10)::double precision');
    expect(storageGridSql('ws.longitude')).toBe('(floor(ws.longitude::numeric * 10 + 0.5) / 10)::double precision');
    for (const bad of ['', 'latitude; DROP TABLE x', 'a.b.c', '1lat', 'lat itude', "lat'", null, undefined, 5]) {
      expect(() => storageGridSql(bad)).toThrow('plain SQL identifier');
    }
    // floor(x * 10 + 0.5) / 10 is the helper's rule (half rounds up), negatives and .05 boundaries included.
    for (const value of [10.1234, -20.4321, 10.25, -10.25, 10.04999, 10.05001, -0.04, 0, 89.96, -179.96]) {
      expect(Math.floor(value * 10 + 0.5) / 10 + 0).toBeCloseTo(toStorageGrid(value), 9);
    }
  });
});

describe('region export, anonymous', () => {
  beforeEach(() => resetWeatherExportRateLimiter());

  it('the query compares grid values with a grid centre, and never the stored column', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    await request(exportServer(regionDb(calls))).get(regionUrl(10.1499, -20.4011)).expect(200);
    const { sql, params } = calls[0];
    expect(sql).toContain(`radians(${GRID_LAT})`);
    expect(sql).toContain(`radians(${GRID_LON})`);
    expect(sql).not.toMatch(/radians\(\s*latitude/);
    expect(sql).not.toMatch(/radians\(\s*longitude/);
    expect(sql).toMatch(/acos\(LEAST\(1\.0, GREATEST\(-1\.0,/);
    expect(params.slice(0, 2)).toEqual([10.1, -20.4]);
  });

  it('every centre inside one 0.1 degree cell gives the same query and the same answer', async () => {
    const seen = new Set<string>();
    for (const [lat, lon] of [[10.0501, -20.4499], [10.1, -20.4], [10.1234, -20.4321], [10.1499, -20.3501]]) {
      resetWeatherExportRateLimiter();
      const calls: Array<{ sql: string; params: unknown[] }> = [];
      const res = await request(exportServer(regionDb(calls))).get(regionUrl(lat, lon)).expect(200);
      seen.add(JSON.stringify({ sql: calls[0].sql, params: calls[0].params, body: { ...res.body, timestamp: null } }));
    }
    expect(seen.size).toBe(1);
  });

  it('moving the centre in fine steps changes membership only where the centre changes cell', async () => {
    // Walk north through the 25 km edge in steps of 0.002 degree (~220 m). On
    // the grid, membership can only change between two centre cells.
    const flips: Array<{ from: number; to: number }> = [];
    let previous: { present: boolean; cell: number } | null = null;
    let present = 0;
    let absent = 0;
    for (let step = 0; step <= 150; step += 1) {
      const lat = 10.2 + step * 0.002;
      resetWeatherExportRateLimiter();
      const res = await request(exportServer(regionDb([]))).get(regionUrl(lat, -20.4)).expect(200);
      const now = { present: res.body.data.count === 1, cell: toStorageGrid(Number(lat.toFixed(4))) };
      if (now.present) present += 1; else absent += 1;
      if (previous && previous.present !== now.present) flips.push({ from: previous.cell, to: now.cell });
      previous = now;
    }
    expect(present).toBeGreaterThan(0);
    expect(absent).toBeGreaterThan(0);
    expect(flips).toHaveLength(1);
    expect(flips[0].from).not.toBe(flips[0].to);
  });

  it.each(['json', 'csv'])('%s rows: public alias, one decimal, whole-km distance, no raw id', async (format) => {
    const res = await request(exportServer(regionDb([]))).get(regionUrl(10.1499, -20.4011, format)).expect(200);
    const text = res.text;
    expect(text).toContain(stationAlias(STATION.id));
    expect(text).not.toContain(STATION.id);
    expect(text).not.toContain('10.1234');
    expect(text).not.toContain('20.4321');
    if (format === 'json') {
      const [row] = res.body.data.observations;
      expect(row).toEqual(expect.objectContaining({
        stationId: stationAlias(STATION.id), latitude: 10.1, longitude: -20.4, distanceKm: 0, rewardAmount: null,
      }));
      expect(res.body.data.filters).toEqual(expect.objectContaining({ lat: 10.1, lon: -20.4, radiusKm: 25 }));
    }
  });

  it('the operator token keeps the exact query, exact rows and the raw id (positive control)', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const res = await request(exportServer(regionDb(calls)))
      .get(regionUrl(10.1499, -20.4011))
      .set('Authorization', `Bearer ${OPERATOR}`)
      .expect(200);
    expect(calls[0].sql).not.toContain(GRID_LAT);
    expect(calls[0].params.slice(0, 2)).toEqual([10.1499, -20.4011]);
    expect(res.body.data.observations[0]).toEqual(expect.objectContaining({
      stationId: STATION.id, latitude: STATION.latitude, longitude: STATION.longitude,
    }));
  });

  it('a station asked for by id is still answered under that id', async () => {
    const executeQuery = async (_sql: string, params: unknown[] = []) =>
      (params[4] as number) > 0
        ? { rows: [] }
        : { rows: [{ station_id: STATION.id, submitted_at: '2026-01-01T00:00:00.000Z', latitude: STATION.latitude, longitude: STATION.longitude }] };
    const res = await request(exportServer(executeQuery))
      .get(`/api/v1/export/stations/${STATION.id}/observations?${RANGE}&format=json`)
      .expect(200);
    expect(res.body.data.observations[0]).toEqual(expect.objectContaining({ stationId: STATION.id, latitude: 10.1, longitude: -20.4 }));
  });
});

describe('leaderboard near filter', () => {
  function leaderboard(calls: Array<{ sql: string; params: unknown[] }>) {
    const app = express();
    app.use('/api/weather/leaderboard', createWeatherLeaderboardRouter({
      db: { execute: async (sql: string, params: unknown[] = []) => { calls.push({ sql, params }); return { rows: [] }; } },
      cache: null,
      rateLimit: null,
    }));
    return app;
  }
  const nearUrl = (near: string, metric: string) =>
    `/api/weather/leaderboard?metric=${metric}&period=7d&limit=10&near=${near}&radius_km=50`;

  it('parseNear puts the centre on the grid', () => {
    expect(parseNear('10.1234,-20.4321', '50')).toEqual({ lat: 10.1, lng: -20.4, radiusKm: 50 });
    expect(parseNear('-0.04,0.04', undefined)).toEqual({ lat: 0, lng: 0, radiusKm: 500 });
    expect(JSON.stringify(parseNear('-0.04,0.04', undefined))).not.toContain('-0');
  });

  it.each(['submissions', 'quality_score'])('%s: box and distance use the row cell, never the stored column', async (metric) => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const res = await request(leaderboard(calls)).get(nearUrl('10.1234,-20.4321', metric)).expect(200);
    const geo = calls.filter((c) => /acos\(/.test(c.sql));
    expect(geo.length).toBeGreaterThan(0);
    for (const { sql, params } of geo) {
      expect(sql).toMatch(/\(floor\(ws\d?\.latitude::numeric \* 10 \+ 0\.5\) \/ 10\)::double precision BETWEEN/);
      expect(sql).not.toMatch(/ws\d?\.latitude BETWEEN/);
      expect(sql).not.toMatch(/ws\d?\.longitude BETWEEN/);
      expect(sql).not.toMatch(/radians\(ws\d?\.(latitude|longitude)\)/);
      expect(params).toContain(10.1);
      expect(params).toContain(-20.4);
      expect(params).not.toContain(10.1234);
      expect(params).not.toContain(-20.4321);
    }
    expect(JSON.stringify(res.body)).not.toContain('10.1234');
    expect(JSON.stringify(res.body)).not.toContain('20.4321');
  });

  it('every centre inside one cell sends the database the same queries', async () => {
    const seen = new Set<string>();
    for (const near of ['10.0501,-20.4499', '10.1,-20.4', '10.1234,-20.4321', '10.1499,-20.3501']) {
      const calls: Array<{ sql: string; params: unknown[] }> = [];
      await request(leaderboard(calls)).get(nearUrl(near, 'submissions')).expect(200);
      seen.add(JSON.stringify(calls));
    }
    expect(seen.size).toBe(1);
  });
});
