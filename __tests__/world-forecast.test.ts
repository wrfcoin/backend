/**
 * The world forecast: the job that fetches NOAA's model, its files, and the read route.
 *
 * The job runs against a small invented world (30 degree grid) and a stand-in for NOAA's server; nothing leaves the
 * computer. The last block reads a real NOAA field of the whole world with ecCodes (CI sets GRIB_TESTS_REQUIRE=1).
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';

jest.mock('../server/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { readGribWorld, type GribWorldField } from '../shared/forecast/grib-point.js';
import { fileBytes, nearestPoint, packLayer, readPointer, readWorldPoint, type WorldAnswer } from '../shared/forecast/world-forecast-file.js';
import { fileUrl, findFields, isWholeMessage, pauseAfter, rainOfStep, rainStart, updateWorldForecast, type JobOptions } from '../shared/forecast/world-forecast-job.js';
import { createWorldForecastRouter, timeZoneAt } from '../server/routes/world-forecast-routes.js';

const HOUR = 3_600_000;
const RUN = Date.UTC(2026, 11, 23, 12);
const DEGREES = 30;
const STEPS = 5; // hours 0, 3, 6, 9, 12
const POINTS = 12 * 7;
let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'world-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); delete process.env.WORLD_FORECAST_ENABLED; delete process.env.WORLD_FORECAST_DIR; });

/** What a field holds, written into the message so that the stand-in reader can give it back. */
interface Content { runMs: number; hour: number; name: string }
function message(content: Content): Buffer {
  const text = Buffer.from(JSON.stringify(content));
  const b = Buffer.alloc(16 + text.length + 4);
  b.write('GRIB', 0); b[7] = 2; b.writeBigUInt64BE(BigInt(b.length), 8);
  text.copy(b, 16); b.write('7777', b.length - 4);
  return b;
}
const namesOf = (hour: number) => {
  const when = hour === 0 ? 'anl' : `${hour} hour fcst`;
  const start = rainStart(hour);
  return [`TMP:2 m above ground:${when}`, `TMP:80 m above ground:${when}`, `UGRD:10 m above ground:${when}`, `VGRD:10 m above ground:${when}`,
    // The first six hours are listed twice, later hours also with the total since the start.
    ...(hour === 0 ? [] : [`APCP:surface:${start}-${hour} hour acc fcst`, `APCP:surface:0-${hour} hour acc fcst`]),
    `LAND:surface:${when}`, `ICEC:surface:${when}`];
};
const stampOf = (runMs: number) => new Date(runMs).toISOString().slice(0, 13).replace(/[-T]/g, '');

/** NOAA's server with the given runs. `change` can spoil an answer. */
function noaa(runs: number[], change: (url: string, range: string | null, answer: Response, tries: number) => Response = (_u, _r, a) => a) {
  const calls: { url: string; range: string | null; agent: string | null }[] = [];
  const fetch = (async (input: any, init: any) => {
    const url = String(input);
    const headers = new Headers(init.headers);
    const range = headers.get('range');
    calls.push({ url, range, agent: headers.get('user-agent') });
    const tries = calls.filter((c) => c.url === url && c.range === range).length;
    const answer = (() => {
      for (const runMs of runs) {
        for (let hour = 0; hour <= (STEPS - 1) * 3; hour += 3) {
          const base = fileUrl(runMs, hour);
          if (url !== base && url !== `${base}.idx`) continue;
          const parts = namesOf(hour).map((name) => ({ name, data: message({ runMs, hour, name }) }));
          if (url.endsWith('.idx')) {
            let at = 0;
            return new Response(parts.map((p, i) => { const line = `${i + 1}:${at}:d=${stampOf(runMs)}:${p.name}:`; at += p.data.length; return line; }).join('\n') + '\n');
          }
          const [from, to] = /^bytes=(\d+)-(\d+)$/.exec(range as string)!.slice(1).map(Number);
          const all = Buffer.concat(parts.map((p) => p.data));
          return new Response(new Uint8Array(all.subarray(from, to + 1)), { status: 206, headers: { 'content-range': `bytes ${from}-${to}/${all.length}` } });
        }
      }
      return new Response('', { status: 404 });
    })();
    return change(url, range, answer, tries);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

/** The invented weather: rain since the last 6-hour mark is 1 mm after 3 hours and `rainAt6` after 6. */
const readField = (rainAt6 = 4) => async (q: { file: string; variable: string; forecastHour: number; fromHour?: number }): Promise<GribWorldField> => {
  const b = readFileSync(q.file);
  const c: Content = JSON.parse(b.toString('utf8', 16, b.length - 4));
  expect(c.hour).toBe(q.forecastHour);
  const value = (i: number): number => {
    switch (q.variable) {
      case 'temperature': return c.hour + i / 100;
      case 'wind_east': return 3;
      case 'wind_north': return -4;
      case 'land': return i % 2;
      default: return c.hour % 6 === 3 ? 1 : rainAt6;
    }
  };
  return {
    variable: q.variable as any, runTime: new Date(c.runMs).toISOString().replace('.000Z', 'Z'), forecastHour: c.hour, fromHour: q.fromHour ?? c.hour,
    degrees: DEGREES, columns: 12, rows: 7, values: Float64Array.from({ length: POINTS }, (_, i) => value(i)),
  };
};
const options = (more: Partial<JobOptions> = {}): JobOptions => ({
  dir, degrees: DEGREES, steps: STEPS, now: () => RUN + 5 * HOUR, fetch: noaa([RUN]).fetch, readField: readField() as any,
  freeBytes: async () => 1e12, wait: async () => {}, ...more,
});
const files = () => readdirSync(dir).sort();
const ok = (a: WorldAnswer) => { if (a.state !== 'ok') throw new Error(a.state); return a; };

describe('the job', () => {
  it('writes the run and serves it', async () => {
    const server = noaa([RUN]);
    expect(await updateWorldForecast(options({ fetch: server.fetch }))).toEqual({ state: 'updated', runTime: '2026-12-23T12:00:00Z' });
    expect(files()).toEqual(['current.json', 'gfs-2026122312.bin']);
    const answer = ok(await readWorldPoint(dir, 60, 60, RUN + 5 * HOUR)); // row 1, column 2: point 14
    expect(answer).toMatchObject({ runTime: '2026-12-23T12:00:00Z', ageHours: 5, old: false, point: { distanceKm: 0, overWater: true } });
    expect(answer.steps.map((s) => s.temperatureC)).toEqual([0.1, 3.1, 6.1, 9.1, 12.1]);
    expect(answer.steps[1]).toEqual({ validTime: '2026-12-23T15:00:00.000Z', temperatureC: 3.1, windKmh: 18, windFromDegrees: 323, rainMm: 1 });
    expect(new Set(server.calls.map((c) => c.agent))).toEqual(new Set(['world-forecast-job/1']));
  });

  it('gives rain for each 3 hours, by subtraction where NOAA gives 6', async () => {
    await updateWorldForecast(options());
    expect(ok(await readWorldPoint(dir, 0, 0, RUN)).steps.map((s) => s.rainMm)).toEqual([null, 1, 3, 1, 3]);
  });

  it('never gives a negative amount', async () => {
    await updateWorldForecast(options({ readField: readField(0.9375) as any })); // 1/16 mm less than after 3 hours
    expect(ok(await readWorldPoint(dir, 0, 0, RUN)).steps.map((s) => s.rainMm)).toEqual([null, 1, 0, 1, 0]);
    expect([...rainOfStep([5, 4.9375, 4.5, Infinity, -Infinity], [5, 5, 5, 0, 0])]).toEqual([0, 0, NaN, NaN, NaN]);
  });

  it('does nothing when the served run is the newest', async () => {
    await updateWorldForecast(options());
    const server = noaa([RUN]);
    expect(await updateWorldForecast(options({ fetch: server.fetch }))).toEqual({ state: 'up_to_date', runTime: '2026-12-23T12:00:00Z' });
    expect(server.calls).toEqual([]);
  });

  it('replaces the old run and removes its file', async () => {
    await updateWorldForecast(options());
    const next = RUN + 12 * HOUR;
    expect(await updateWorldForecast(options({ now: () => next + 5 * HOUR, fetch: noaa([RUN, next]).fetch }))).toMatchObject({ state: 'updated' });
    expect(files()).toEqual(['current.json', 'gfs-2026122400.bin']);
  });

  it('keeps the served run while a late run is not there, and takes an earlier one when there is none', async () => {
    const early = RUN - 12 * HOUR;
    expect(await updateWorldForecast(options({ fetch: noaa([]).fetch }))).toEqual({ state: 'not_ready', runTime: null });
    expect(await updateWorldForecast(options({ fetch: noaa([early]).fetch }))).toEqual({ state: 'updated', runTime: '2026-12-23T00:00:00Z' });
    expect(await updateWorldForecast(options({ fetch: noaa([early]).fetch }))).toEqual({ state: 'up_to_date', runTime: '2026-12-23T00:00:00Z' });
  });

  it('does not start a run whose last step is missing', async () => {
    const server = noaa([RUN], (url, _r, a) => (url.endsWith('f012.idx') ? new Response('', { status: 404 }) : a));
    expect(await updateWorldForecast(options({ fetch: server.fetch }))).toMatchObject({ state: 'not_ready' });
    expect(server.calls.every((c) => c.url.endsWith('.idx'))).toBe(true);
  });

  const next = RUN + 12 * HOUR;
  const f006 = (url: string) => url === fileUrl(next, 6);
  it.each<[string, Parameters<typeof noaa>[1], string]>([
    ['a missing step', (url, _r, a) => (url === `${fileUrl(next, 6)}.idx` ? new Response('', { status: 404 }) : a), 'does not have this file'],
    ['a field that is not listed', (url, _r, a) => (url === `${fileUrl(next, 6)}.idx` ? new Response(`1:0:d=${stampOf(next)}:ICEC:surface:anl:\n`) : a), 'has no "TMP'],
    ['a download that is cut off', (url, range, a) => (f006(url) ? new Response(new Uint8Array(30), { status: 206, headers: { 'content-range': `${range!.replace('=', ' ')}/9999` } }) : a), 'cut off or damaged'],
    ['a download that is too large', (url, range, a) => (f006(url) ? new Response(new Uint8Array(5000), { status: 206, headers: { 'content-range': `${range!.replace('=', ' ')}/9999` } }) : a), 'larger than allowed'],
    ['the whole file instead of a part', (url, _r, a) => (f006(url) ? new Response('x', { status: 200 }) : a), 'NOAA answered 200'],
    ['another part of the file', (url, _r, a) => { if (f006(url)) a.headers.set('content-range', 'bytes 0-1/9999'); return a; }, 'another part'],
  ])('keeps the served run after %s', async (_name, change, why) => {
    await updateWorldForecast(options());
    const before = readFileSync(path.join(dir, 'current.json'), 'utf8');
    await expect(updateWorldForecast(options({ now: () => next + 5 * HOUR, fetch: noaa([next], change).fetch }))).rejects.toThrow(why);
    expect(files()).toEqual(['current.json', 'gfs-2026122312.bin']);
    expect(readFileSync(path.join(dir, 'current.json'), 'utf8')).toBe(before);
    expect(ok(await readWorldPoint(dir, 0, 0, next + 7 * HOUR))).toMatchObject({ ageHours: 19, old: true });
  });

  it('tries a failed request again', async () => {
    const server = noaa([RUN], (url, _r, a, tries) => (url === fileUrl(RUN, 6) && tries < 3 ? new Response('', { status: 503 }) : a));
    expect(await updateWorldForecast(options({ fetch: server.fetch }))).toMatchObject({ state: 'updated' });
  });

  it('keeps the served run when there is too little space, and fetches nothing of the new one', async () => {
    await updateWorldForecast(options());
    const server = noaa([next]);
    const log = jest.fn();
    const need = fileBytes(DEGREES, STEPS) + 64 * 1024 * 1024 + 1000;
    const more = { now: () => next + 5 * HOUR, fetch: server.fetch, keepFreeBytes: 1000, log };
    expect(await updateWorldForecast(options({ ...more, freeBytes: async () => need - 1 }))).toEqual({ state: 'no_space', runTime: '2026-12-23T12:00:00Z' });
    expect(server.calls.filter((c) => c.range)).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Too little free space'));
    expect(files()).toEqual(['current.json', 'gfs-2026122312.bin']);
    expect(await updateWorldForecast(options({ ...more, freeBytes: async () => need }))).toMatchObject({ state: 'updated' });
  });

  it('refuses a field of another run or grid', async () => {
    const wrong = (change: object) => async (q: any) => ({ ...(await readField()(q)), ...change });
    await expect(updateWorldForecast(options({ readField: wrong({ runTime: '2026-12-23T06:00:00Z' }) as any }))).rejects.toThrow('another run or grid');
    await expect(updateWorldForecast(options({ readField: wrong({ columns: 24 }) as any }))).rejects.toThrow('another run or grid');
    expect(files()).toEqual([]);
  });

  it('removes what a stopped job left behind, and nothing else', async () => {
    mkdirSync(path.join(dir, 'incoming'));
    for (const f of ['incoming/field.grib2', 'gfs-2026122200.bin', 'notes.txt']) writeFileSync(path.join(dir, f), 'x');
    await updateWorldForecast(options());
    expect(files()).toEqual(['current.json', 'gfs-2026122312.bin', 'notes.txt']);
  });

  it('gives up on a run that takes too long', async () => {
    let t = RUN + 5 * HOUR;
    await expect(updateWorldForecast(options({ now: () => (t += 10 * 60_000) }))).rejects.toThrow('took too long');
  });

  it('waits longer after each failure', () => {
    expect([0, 1, 2, 3, 4, 9].map((n) => pauseAfter(n) / HOUR)).toEqual([1 / 3, 1, 2, 4, 6, 6]);
  });

  it('is off without its switch', () => {
    const script = path.resolve(__dirname, '../scripts/world-forecast-job.mjs');
    const start = (env: object, ...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 20_000, env: { PATH: process.env.PATH, ...env } as any });
    expect(start({ WORLD_FORECAST_DIR: dir })).toMatchObject({ status: 0, stdout: expect.stringContaining('switched off') });
    expect(start({ WORLD_FORECAST_JOB_ENABLED: 'true' }).status).toBe(2);
    expect(start({ WORLD_FORECAST_JOB_ENABLED: 'true', WORLD_FORECAST_DIR: dir }, '--check').status).toBe(1);
    expect(files()).toEqual([]);
  });
});

describe('the index and the messages', () => {
  it('knows where the 6-hour rain amounts start', () => {
    expect([3, 6, 9, 12, 24, 27, 120].map(rainStart)).toEqual([0, 0, 6, 6, 18, 24, 114]);
  });

  it('refuses an index of another run, a line it does not know and a last field without an end', () => {
    const line = (n: number, at: number, name: string, run = '2026122312') => `${n}:${at}:d=${run}:${name}:`;
    const names = ['TMP:2 m above ground:anl', 'UGRD:10 m above ground:anl', 'VGRD:10 m above ground:anl', 'LAND:surface:anl'];
    const index = (run?: string) => names.map((n, i) => line(i + 1, i * 100, n, run)).join('\n');
    expect(findFields(`${index()}\n${line(5, 400, 'ICEC:surface:anl')}\n`, RUN, 0).map((f) => [f.variable, f.from, f.to])).toEqual([['temperature', 0, 99], ['wind_east', 100, 199], ['wind_north', 200, 299], ['land', 300, 399]]);
    expect(() => findFields(index(), RUN, 0)).toThrow('no usable size');
    expect(() => findFields(index('2026122300'), RUN, 0)).toThrow('another run');
    expect(() => findFields('<html>', RUN, 0)).toThrow('not understood');
  });

  it('takes only whole messages', () => {
    const b = message({ runMs: RUN, hour: 0, name: 'x' });
    expect(isWholeMessage(b)).toBe(true);
    expect(isWholeMessage(b.subarray(0, b.length - 1))).toBe(false);
    expect(isWholeMessage(Buffer.concat([b, b]))).toBe(false);
    const spoiled = Buffer.from(b); spoiled.write('0000', b.length - 4);
    expect(isWholeMessage(spoiled)).toBe(false);
  });
});

describe('the nearest point', () => {
  const near = (lat: number, lon: number) => { const p = nearestPoint(lat, lon, 0.25); return [p.latitude, p.longitude, Math.round(p.distanceKm * 10) / 10]; };
  it.each([
    ['a city', 35.7, 139.7, [35.75, 139.75, 7.2]],
    ['just west of the date line', 0, 179.9, [0, 180, 11.1]],
    ['just east of the date line', 0, -179.9, [0, 180, 11.1]],
    ['180 E', 0, 180, [0, 180, 0]],
    ['180 W', 0, -180, [0, 180, 0]],
    ['just west of Greenwich', 51.5, -0.1, [51.5, 0, 6.9]],
    ['the north pole', 90, 45, [90, 45, 0]],
    ['near the north pole', 89.9, 10, [90, 10, 11.1]],
    ['the south pole', -90, -120, [-90, -120, 0]],
  ])('%s', (_name, lat, lon, want) => { expect(near(lat, lon)).toEqual(want); });

  it('stays inside the grid', () => {
    expect(nearestPoint(-90, 179.9, 0.25).index).toBe(720 * 1440 + 720);
    expect(nearestPoint(-90, -0.1, 0.25).index).toBe(720 * 1440);
  });
});

describe('the file', () => {
  it('stores a value that does not fit as missing', () => {
    const b = packLayer('precipitation', [655, 700, NaN]);
    expect([0, 1, 2].map((i) => b.readInt16LE(i * 2))).toEqual([32750, -32768, -32768]);
  });

  it('gives no wind direction at a pole, but its speed', async () => {
    await updateWorldForecast(options());
    for (const latitude of [90, -90]) expect(ok(await readWorldPoint(dir, latitude, 100, RUN)).steps[0]).toMatchObject({ windKmh: 18, windFromDegrees: null });
  });

  it('says whether the point is over water', async () => {
    await updateWorldForecast(options());
    expect(ok(await readWorldPoint(dir, 0, 0, RUN)).point.overWater).toBe(true);
    expect(ok(await readWorldPoint(dir, 0, 30, RUN)).point.overWater).toBe(false);
  });

  it('is old after 18 hours and gone after 36', async () => {
    await updateWorldForecast(options());
    const at = (hours: number) => readWorldPoint(dir, 0, 0, RUN + hours * HOUR);
    expect(await at(18)).toMatchObject({ old: false });
    expect(await at(18.1)).toMatchObject({ old: true });
    expect(await at(36)).toMatchObject({ state: 'ok', old: true });
    expect(await at(36.1)).toEqual({ state: 'too_old' });
  });

  it('has no answer without a run, with a file of the wrong size, or with a note that points elsewhere', async () => {
    expect(await readWorldPoint(dir, 0, 0, RUN)).toEqual({ state: 'none' });
    await updateWorldForecast(options());
    expect(await readWorldPoint(dir, NaN, 0, RUN)).toEqual({ state: 'none' });
    expect(await readWorldPoint(dir, 91, 0, RUN)).toEqual({ state: 'none' });
    // Tolerated clock skew (up to 1 h ahead) clamps ageHours to 0; beyond 1 h returns none.
    expect(ok(await readWorldPoint(dir, 0, 0, RUN - 30 * 60_000))).toMatchObject({ ageHours: 0, old: false });
    expect(await readWorldPoint(dir, 0, 0, RUN - 2 * HOUR)).toEqual({ state: 'none' });
    truncateSync(path.join(dir, 'gfs-2026122312.bin'), 100);
    expect(await readWorldPoint(dir, 0, 0, RUN)).toEqual({ state: 'none' });
    const note = JSON.parse(readFileSync(path.join(dir, 'current.json'), 'utf8'));
    writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ ...note, file: '../../etc/passwd' }));
    expect(await readPointer(dir)).toBeNull();
  });

  it('health check matches clock-skew cutoff', async () => {
    await updateWorldForecast(options());
    const script = path.resolve(__dirname, '../scripts/world-forecast-job.mjs');
    const note = JSON.parse(readFileSync(path.join(dir, 'current.json'), 'utf8'));
    const check = () => spawnSync(process.execPath, [script, '--check'], {
      encoding: 'utf8', timeout: 20_000,
      env: { PATH: process.env.PATH, WORLD_FORECAST_JOB_ENABLED: 'true', WORLD_FORECAST_DIR: dir } as any,
    }).status;
    writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ ...note, runTime: new Date(Date.now() + 30 * 60_000).toISOString() }));
    expect(check()).toBe(0);
    writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ ...note, runTime: new Date(Date.now() + 61 * 60_000).toISOString() }));
    expect(check()).toBe(1);
  });

  it('refuses symlinked pointer and data files', async () => {
    await updateWorldForecast(options());
    const bin = path.join(dir, 'gfs-2026122312.bin');
    const outside = path.join(dir, 'real.bin');
    writeFileSync(outside, readFileSync(bin));
    unlinkSync(bin);
    symlinkSync(outside, bin);
    expect(await readWorldPoint(dir, 0, 0, RUN)).toEqual({ state: 'none' });

    const ptr = path.join(dir, 'current.json');
    const realPtr = path.join(dir, 'real.json');
    writeFileSync(realPtr, readFileSync(ptr));
    unlinkSync(ptr);
    symlinkSync(realPtr, ptr);
    expect(await readPointer(dir)).toBeNull();
  });
});

describe('the route', () => {
  const get = (square: string, now = RUN + 5 * HOUR, max?: number) => request(express().use('/w', createWorldForecastRouter({ now: () => now, max }))).get(`/w/${square}`);
  const on = () => { process.env.WORLD_FORECAST_ENABLED = 'true'; process.env.WORLD_FORECAST_DIR = dir; };

  it('is off without its switch, even with data', async () => {
    await updateWorldForecast(options());
    on(); process.env.WORLD_FORECAST_ENABLED = 'yes';
    expect((await get('0.0,0.0')).status).toBe(404);
  });

  it('answers with the credit and no coordinates', async () => {
    await updateWorldForecast(options()); on();
    const r = await get('0.0,30.0');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ source: 'NOAA GFS', credit: 'Forecast data: NOAA GFS', ageHours: 5, old: false, point: { distanceKm: 0, overWater: false } });
    expect(r.body.steps).toHaveLength(STEPS);
    expect(JSON.stringify(r.body)).not.toMatch(/latitude|longitude/);
  });

  it('names the time zone of the place, and none on the open sea', async () => {
    await updateWorldForecast(options()); on();
    expect((await get('40.4,-3.7')).body.timeZone).toBe('Europe/Madrid');
    expect((await get('0.0,-30.1')).body.timeZone).toBeNull();
    expect([[39.5, 76], [28.6, 77.2], [-17.8, 178], [90, 0]].map(([a, b]) => timeZoneAt(a, b))).toEqual(['Asia/Urumqi', 'Asia/Kolkata', 'Pacific/Fiji', null]);
  });

  it.each(['35.71,139.7', '35,139', '91.0,0.0', '0.0,180.1', 'x', '1.0,2.0,3.0', '..', '%2e%2e%2f0.0', '1.0%2f2.0', 'NaN,0.0', '9'.repeat(200)])('refuses %s', async (square) => {
    on();
    expect([400, 404]).toContain((await get(square)).status);
  });

  it('says when there is nothing to show', async () => {
    on();
    expect((await get('0.0,0.0')).body.error.code).toBe('WORLD_FORECAST_UNAVAILABLE');
    await updateWorldForecast(options());
    const r = await get('0.0,0.0', RUN + 37 * HOUR);
    expect([r.status, r.body.error.code]).toEqual([503, 'WORLD_FORECAST_TOO_OLD']);
  });

  it('never starts a download', async () => {
    on();
    const spy = jest.spyOn(globalThis, 'fetch');
    await get('0.0,0.0', RUN + 60 * HOUR);
    expect(spy).not.toHaveBeenCalled();
    expect(existsSync(path.join(dir, 'incoming'))).toBe(false);
    spy.mockRestore();
  });
});

describe('a field of the whole world', () => {
  const keys = { shortName: '2t', typeOfLevel: 'heightAboveGround', level: 2, units: 'K', dataDate: 20261223, dataTime: 1200, stepRange: 3, stepUnits: 1, centre: 'kwbc', gridType: 'regular_ll', Ni: 4, Nj: 3 };
  const lines = [90, 0, -90].flatMap((lat) => [0, 90, 180, 270].map((lon) => `${lat}.000 ${lon}.000 273.1500`));
  const program = (name: string, text: string, code = 0) => {
    const f = path.join(dir, name);
    writeFileSync(`${f}.txt`, text); writeFileSync(f, `#!/bin/sh\ncat '${f}.txt'\nexit ${code}\n`); chmodSync(f, 0o755);
    return f;
  };
  const read = (change: object = {}, data = lines, code = 0) => {
    writeFileSync(path.join(dir, 'x.grib2'), 'x');
    return readGribWorld({ file: path.join(dir, 'x.grib2'), variable: 'temperature' },
      { listProgram: program('ls', JSON.stringify({ messages: [{ ...keys, ...change }] })), dataProgram: program('data', `Latitude Longitude Value\n${data.join('\n')}\n`, code) });
  };

  it('has every point', async () => {
    const f = await read();
    expect(f).toMatchObject({ runTime: '2026-12-23T12:00:00Z', forecastHour: 3, columns: 4, rows: 3, degrees: 90 });
    expect([...f.values]).toEqual(Array(12).fill(0));
  });

  it.each<[string, object, string[], number, string]>([
    ['a part of the world', { Nj: 2 }, lines, 0, 'whole world on a regular grid'],
    ['another grid', { gridType: 'unstructured_grid' }, lines, 0, 'whole world on a regular grid'],
    ['a point missing', {}, lines.slice(1), 0, 'point by point'],
    ['the end missing', {}, lines.slice(0, -1), 0, 'point by point'],
    ['points too many', {}, [...lines, lines[0]], 0, 'point by point'],
    ['rows from south to north', {}, [...lines].reverse(), 0, 'point by point'],
    ['a value that is no number', {}, ['90.000 0.000 nan', ...lines.slice(1)], 0, 'point by point'],
    ['a damaged file', {}, lines, 1, 'damaged or cut off'],
    ['other units', { units: 'C' }, lines, 0, 'expected "K"'],
  ])('refuses %s', async (_name, change, data, code, why) => { await expect(read(change, data, code)).rejects.toThrow(why); });

  const real = spawnSync('grib_ls', ['-V']).error === undefined || process.env.GRIB_TESTS_REQUIRE === '1' ? it : it.skip;
  real('reads a real NOAA field with ecCodes', async () => {
    const at = (name: string) => path.join(__dirname, 'fixtures/forecast', name);
    const f = await readGribWorld({ file: at('gfs_2026122312_f000_world_land.grib2'), variable: 'land', forecastHour: 0 });
    expect(f).toMatchObject({ runTime: '2026-12-23T12:00:00Z', degrees: 1, columns: 360, rows: 181 });
    const land = (lat: number, lon: number) => f.values[nearestPoint(lat, lon, 1).index];
    expect([land(23, 10), land(-90, 0), land(-25, 135), land(90, 0), land(0, -140), land(0, 180)]).toEqual([1, 1, 1, 0, 0, 0]);
    await expect(readGribWorld({ file: at('gfs_2026122312_f006_small.grib2'), variable: 'temperature' })).rejects.toThrow('whole world');
  });
});
