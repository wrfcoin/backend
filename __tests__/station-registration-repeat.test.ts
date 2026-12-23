/**
 * The same station request sent again within 10 minutes (the first answer was lost, or a double click)
 * returns the station it already made, when no device tells two stations apart. Made-up values only.
 */
import { jest } from '@jest/globals';
import pg from 'pg';
import {
  REPEATED_REQUEST_MINUTES, REPEATED_REQUEST_SQL, registerStation, type FetchLike, type QueryablePool,
} from '../server/services/station-registration-service.js';

const KEY = 'a'.repeat(64);
const OWNER = '0x' + '11'.repeat(20);
const OTHER = '0x' + '22'.repeat(20);
const MAC = 'AA:BB:CC:DD:EE:01';
const input = { name: 'Garden', latitude: 10.31, longitude: -20.72, provider: 'davis', hardware: 'Davis Vantage', elevation_meters: 12 };
const fetchFn: FetchLike = async () => ({ ok: true, status: 200, json: async () => [{ macAddress: MAC }] }) as any;

describe('registerStation: the same request again (fake database)', () => {
  const FIRST = { station_id: 'pws-0123456789abcdef', metadata: { ingestionStatus: 'pending', elevation_m: 12, elevation_source: 'operator' } };
  function pool(found: unknown[] = [FIRST]) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const p: QueryablePool = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql === REPEATED_REQUEST_SQL) return { rows: found };
        return { rows: sql.includes('COUNT(*)') ? [{ n: 10 }] : [] };
      }) as any,
    };
    return { p, calls, wrote: () => calls.some(c => /INSERT|UPDATE/.test(c.sql)), looked: () => calls.filter(c => c.sql === REPEATED_REQUEST_SQL) };
  }
  const run = (p: QueryablePool, body: Record<string, unknown>, options = {}) =>
    registerStation(body, OWNER, { pool: p, fetchFn, encryptionKey: KEY }, () => 'abc123', options);

  it('returns the existing station, writes nothing, and works at the limit of 10', async () => {
    const { p, wrote, looked, calls } = pool();
    const res = await run(p, { ...input, name: '  Garden ' });
    expect(res).toMatchObject({ status: 200, body: { success: true, alreadyRegistered: true, stationId: 'pws-0123456789abcdef', ingestionStatus: 'pending', elevation: { elevationMeters: 12, source: 'operator' } } });
    expect(wrote()).toBe(false);
    expect(looked()[0].params).toEqual([OWNER, 'Garden', 'davis', 10.3, -20.7, '10.3,-20.7', 'Davis Vantage', REPEATED_REQUEST_MINUTES]);
    // Looked up only under the per-owner lock, so two requests at once cannot both miss it.
    expect(calls.findIndex(c => c.sql.includes('pg_advisory_xact_lock(589'))).toBeLessThan(calls.indexOf(looked()[0]));
  });

  it('with nothing found the limit of 10 still refuses', async () => {
    const { p, wrote } = pool([]);
    expect(await run(p, input)).toMatchObject({ status: 429, body: { error: 'STATION_LIMIT_REACHED' } });
    expect(wrote()).toBe(false);
  });

  it.each([
    ['a device (MAC)', { provider: 'ambient', ambientApiKey: 'k', ambientAppKey: 'a', mac: MAC }, {}],
    ['a hardware key', { hardwarePubkey: 'ab'.repeat(32) }, {}],
    ['a station id', { stationId: 'my-own-id' }, {}],
    ['an admin override', {}, { isAdminOverride: true }],
  ])('a request with %s is not matched this way', async (_name, extra, options) => {
    const { p, looked } = pool();
    await run(p, { ...input, ...extra }, options);
    expect(looked()).toEqual([]);
  });
});

const PG_URL = process.env.BACKFILL_TEST_PG_URL;
if (process.env.BACKFILL_REQUIRE_PG === '1' && !PG_URL) throw new Error('BACKFILL_REQUIRE_PG=1 but BACKFILL_TEST_PG_URL is not set');

(PG_URL ? describe : describe.skip)('registerStation: the same request again (real PostgreSQL)', () => {
  const schema = `station_repeat_${process.pid}`;
  let admin: pg.Client;
  let sql: pg.Pool;
  let made = 0;
  /** One transaction on its own connection, as the route does. */
  async function register(overrides: Record<string, unknown> = {}, owner = OWNER, holdMs = 0) {
    const conn = await sql.connect();
    const pool = { query: async (text: string, params: unknown[] = []) => ({ rows: (await conn.query(text, params as any[])).rows }) } as QueryablePool;
    try {
      await conn.query('BEGIN');
      const result = await registerStation({ ...input, ...overrides }, owner, { pool, fetchFn, encryptionKey: KEY }, () => `n${++made}`);
      if (holdMs) await new Promise(resolve => setTimeout(resolve, holdMs));
      await conn.query(result.status < 400 ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await conn.query('ROLLBACK');
      throw error;
    } finally { conn.release(); }
  }
  const count = async () => Number((await sql.query('SELECT COUNT(*) AS n FROM weather_stations')).rows[0].n);

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    sql = new pg.Pool({ connectionString: PG_URL, max: 6, options: `-c search_path=${schema}` });
    await sql.query(`CREATE TABLE weather_stations (
      id serial PRIMARY KEY, station_id text NOT NULL UNIQUE, owner_address text NOT NULL, location text NOT NULL,
      is_active boolean DEFAULT true NOT NULL, created_at timestamp DEFAULT now() NOT NULL, updated_at timestamp DEFAULT now() NOT NULL,
      metadata jsonb, latitude double precision, longitude double precision, name text, station_type text)`);
  });
  beforeEach(async () => { await sql.query('TRUNCATE weather_stations'); });
  afterAll(async () => {
    await sql?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  it('a repeat returns the first station and adds no row', async () => {
    const first = await register();
    expect(first.status).toBe(201);
    const again = await register();
    expect(again).toMatchObject({ status: 200, body: { stationId: first.body.stationId, alreadyRegistered: true, ingestionStatus: 'pending', elevation: { elevationMeters: 12 } } });
    expect(await count()).toBe(1);
  });

  it('two at once make one station', async () => {
    const [a, b] = await Promise.all([register({}, OWNER, 200), register({}, OWNER, 200)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.stationId).toBe(b.body.stationId);
    expect(await count()).toBe(1);
  });

  it('never matches another owner\'s station', async () => {
    const mine = await register();
    const theirs = await register({}, OTHER);
    expect(theirs.status).toBe(201);
    expect(theirs.body.stationId).not.toBe(mine.body.stationId);
    expect((await register({}, OTHER.toUpperCase().replace('0X', '0x'))).body.stationId).toBe(theirs.body.stationId);
  });

  it.each([
    ['name', { name: 'Garden 2' }], ['brand', { provider: 'tempest' }], ['latitude', { latitude: 10.4 }], ['longitude', { longitude: -20.8 }],
    ['place name', { location: 'Back yard' }], ['hardware', { hardware: 'Other' }],
  ])('another %s is another station', async (_name, change) => {
    await register();
    expect((await register(change)).status).toBe(201);
    expect(await count()).toBe(2);
  });

  it('after 10 minutes, or once the first is switched off, it is a new station', async () => {
    await register();
    await sql.query(`UPDATE weather_stations SET created_at = now() - interval '9 minutes 50 seconds'`);
    expect((await register()).status).toBe(200);
    await sql.query(`UPDATE weather_stations SET created_at = now() - interval '10 minutes 1 second'`);
    expect((await register()).status).toBe(201);
    await sql.query('UPDATE weather_stations SET is_active = false');
    expect((await register()).status).toBe(201);
  });

  it('the limit of 10 stays, and a repeat of the tenth still answers', async () => {
    for (let i = 1; i <= 10; i += 1) expect((await register({ name: `S${i}` })).status).toBe(201);
    expect((await register({ name: 'S11' })).status).toBe(429);
    expect((await register({ name: 'S10' })).status).toBe(200);
    expect(await count()).toBe(10);
  });
});
