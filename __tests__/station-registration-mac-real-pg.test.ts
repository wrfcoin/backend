/**
 * One MAC = one active station (owner ruling 2026-09-27, backend#1261 / #1267
 * review P2-1) against a REAL PostgreSQL. Runs when BACKFILL_TEST_PG_URL points
 * at a disposable database (CI sets it for `npm test`); creates and drops its
 * own schema. Every registration runs on its own reserved connection inside
 * BEGIN/COMMIT, exactly as the route does, so the advisory locks are real.
 * Uses `pg` (the production driver) so jsonb parameters encode as they do live.
 */
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STATION_DEVICE_STATE_SQL, registerStation, type FetchLike, type QueryablePool } from '../server/services/station-registration-service.js';
import { STATION_DEVICE_RECHECK_SQL, canonicalDeviceId, releaseStaleStationClaim } from '../server/services/website-station-auto-registration.js';
import { deviceHash } from '../server/utils/device-mac.js';

const PG_URL = process.env.BACKFILL_TEST_PG_URL;
if (process.env.BACKFILL_REQUIRE_PG === '1' && !PG_URL) {
  throw new Error('BACKFILL_REQUIRE_PG=1 but BACKFILL_TEST_PG_URL is not set');
}
const describePg = PG_URL ? describe : describe.skip;

const MAC = 'AA:BB:CC:DD:EE:FF';
const input = { name: 'Garden', latitude: 1, longitude: 2, provider: 'ambient', mac: MAC, ambientApiKey: 'k', ambientAppKey: 'a', elevation_meters: 10 };
const fetchFn: FetchLike = async () => ({ ok: true, status: 200, json: async () => [{ macAddress: MAC }] }) as any;

describePg('one MAC = one active station on real PostgreSQL (#1261 P2-1)', () => {
  const schema = `mac_unique_1261_${process.pid}`;
  let admin: pg.Client;
  let sql: pg.Pool;

  /** One route-shaped transaction; holdMs keeps it open after the service returns. */
  async function register(stationId: string, owner: string, overrides: Record<string, unknown> = {}, holdMs = 0) {
    const conn = await sql.connect();
    const pool: QueryablePool = {
      query: async (text: string, params: unknown[] = []) => ({ rows: (await conn.query(text, params as any[])).rows }),
    } as QueryablePool;
    try {
      await conn.query('BEGIN');
      const result = await registerStation({ ...input, stationId, ...overrides }, owner, { pool, fetchFn, encryptionKey: 'a'.repeat(64) }, () => stationId);
      if (holdMs) await new Promise(resolve => setTimeout(resolve, holdMs));
      await conn.query(result.status < 400 ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await conn.query('ROLLBACK');
      throw error;
    } finally {
      conn.release();
    }
  }
  const activeWithMac = async () =>
    (await sql.query(`SELECT station_id FROM weather_stations WHERE is_active AND lower(btrim(metadata->>'mac')) = $1 ORDER BY station_id`, [MAC.toLowerCase()])).rows.map(r => r.station_id);

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    sql = new pg.Pool({ connectionString: PG_URL, max: 6, options: `-c search_path=${schema}` });
    await sql.query(`CREATE TABLE weather_stations (
      id serial PRIMARY KEY,
      station_id text NOT NULL UNIQUE,
      owner_address text NOT NULL,
      location text NOT NULL,
      is_active boolean DEFAULT true NOT NULL,
      created_at timestamp DEFAULT now() NOT NULL,
      updated_at timestamp DEFAULT now() NOT NULL,
      metadata jsonb,
      latitude double precision,
      longitude double precision,
      name text,
      station_type text)`);
    await sql.query(`CREATE TABLE station_provider_credentials (
      id serial PRIMARY KEY,
      station_id text NOT NULL REFERENCES weather_stations(station_id) ON DELETE CASCADE,
      provider text NOT NULL DEFAULT 'ambient',
      encrypted_api_key text NOT NULL, key_iv text NOT NULL, key_tag text NOT NULL,
      encrypted_app_key text, app_iv text, app_tag text,
      created_at timestamptz NOT NULL DEFAULT now(), rotated_at timestamptz,
      UNIQUE (station_id, provider))`);
  });

  // The website claim tables, as automatic website registration uses them.
  beforeAll(async () => {
    const migration = readFileSync(join(__dirname, '..', 'drizzle', 'migrations', '0048_website_station_device_claims.sql'), 'utf8');
    await sql.query(migration);
    await sql.query(`CREATE TABLE IF NOT EXISTS website_station_chain_registrations (station_id text PRIMARY KEY, status text NOT NULL)`);
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  beforeEach(async () => {
    await sql.query('TRUNCATE weather_stations CASCADE');
    await sql.query('TRUNCATE website_station_device_claims, website_station_chain_registrations').catch(() => undefined);
  });

  it('same owner: s1 then s2 with one MAC -> 409 MAC_TAKEN; re-binding s1 stays 201', async () => {
    expect((await register('s1', 'owner-a')).status).toBe(201);
    const second = await register('s2', 'OWNER-A', { mac: ' aa:bb:cc:dd:ee:ff ' });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('MAC_TAKEN');
    expect((await register('s1', 'owner-a')).status).toBe(201);
    expect((await register('s1', 'owner-a', { mac: undefined })).status).toBe(201);
    expect(await activeWithMac()).toEqual(['s1']);
  });

  it('an inactive station does not hold its MAC', async () => {
    expect((await register('s1', 'owner-a')).status).toBe(201);
    await sql.query(`UPDATE weather_stations SET is_active = false WHERE station_id = 's1'`);
    expect((await register('s2', 'owner-a')).status).toBe(201);
    expect(await activeWithMac()).toEqual(['s2']);
  });

  it('race: one owner binding one MAC to two stations concurrently -> exactly one wins', async () => {
    const results = await Promise.all([
      register('race-1', 'owner-a', {}, 150),
      register('race-2', 'owner-a', { mac: 'aa:bb:cc:dd:ee:ff' }, 150),
    ]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    expect(results.find(r => r.status === 409)?.body.error).toBe('MAC_TAKEN');
    expect(await activeWithMac()).toHaveLength(1);
  });

  it('race: mixed owners and stations on one MAC -> exactly one active holder', async () => {
    const results = await Promise.all(
      ['owner-a', 'owner-a', 'owner-b', 'owner-b', 'owner-c'].map((owner, i) => register(`mix-${i}`, owner, {}, 100)),
    );
    expect(results.filter(r => r.status === 201)).toHaveLength(1);
    expect(results.filter(r => r.status === 409)).toHaveLength(4);
    expect(await activeWithMac()).toHaveLength(1);
  });

  // #1272 on real PostgreSQL: the query's regexp_replace/lower/btrim must agree with canonicalMac.
  it.each(['AA-BB-CC-DD-EE-FF', 'aabbccddeeff', ' Aa:bB:cC:dD:eE:fF '])('a legacy row stored as %j blocks another owner (409)', async legacy => {
    await sql.query(
      `INSERT INTO weather_stations (station_id, owner_address, location, is_active, metadata, latitude, longitude, name)
       VALUES ('legacy', 'owner-b', 'x', true, $1::jsonb, 1, 2, 'legacy')`,
      [JSON.stringify({ mac: legacy })],
    );
    const result = await register('s-new', 'owner-a');
    expect(result.status).toBe(409);
    expect(result.body.error).toBe('MAC_TAKEN');
  });

  it.each(['Ambient', 'AMBIENT', ' ambient '])('a legacy row tagged %j still reserves its MAC (409)', async provider => {
    await sql.query(
      `INSERT INTO weather_stations (station_id, owner_address, location, is_active, metadata, latitude, longitude, name)
       VALUES ('legacy', 'owner-b', 'x', true, $1::jsonb, 1, 2, 'legacy')`,
      [JSON.stringify({ mac: MAC.toLowerCase(), provider })],
    );
    expect((await register('s-new', 'owner-a')).status).toBe(409);
  });

  it('a pending-provider row (ecowitt) still does not reserve the MAC', async () => {
    await sql.query(
      `INSERT INTO weather_stations (station_id, owner_address, location, is_active, metadata, latitude, longitude, name)
       VALUES ('legacy', 'owner-b', 'x', true, $1::jsonb, 1, 2, 'legacy')`,
      [JSON.stringify({ mac: MAC.toLowerCase(), provider: 'ecowitt' })],
    );
    expect((await register('s-new', 'owner-a')).status).toBe(201);
  });

  it('race: two spellings of one MAC from different owners serialize on one lock -> exactly one wins', async () => {
    const results = await Promise.all([
      register('sp-1', 'owner-a', { mac: 'AA:BB:CC:DD:EE:FF' }, 150),
      register('sp-2', 'owner-b', { mac: 'aa-bb-cc-dd-ee-ff' }, 150),
    ]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
  });

  // Website claims on: the claim-aware hold compares validated keys on real PostgreSQL.
  const SALT = 'salt-0123456789abcdef';
  const WEB = { websiteAutoRegistration: true, websiteDeviceHashSalt: SALT };
  async function registerWeb(stationId: string, owner: string, overrides: Record<string, unknown>,
    devices: string[], hook?: (text: string) => Promise<void>) {
    const conn = await sql.connect();
    const pool: QueryablePool = {
      query: async (text: string, params: unknown[] = []) => {
        const rows = (await conn.query(text, params as any[])).rows;
        if (hook) await hook(text);
        return { rows };
      },
    } as QueryablePool;
    const fetchDevices: FetchLike = async () => ({ ok: true, status: 200, json: async () => devices.map(macAddress => ({ macAddress })) }) as any;
    try {
      await conn.query('BEGIN');
      const result = await registerStation({ ...input, stationId, ...overrides }, owner,
        { pool, fetchFn: fetchDevices, encryptionKey: 'a'.repeat(64) }, () => stationId, WEB);
      await conn.query(result.status < 400 ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await conn.query('ROLLBACK');
      throw error;
    } finally {
      conn.release();
    }
  }
  const station = (id: string, owner: string, mac: string) => sql.query(
    `INSERT INTO weather_stations (station_id, owner_address, location, is_active, metadata, latitude, longitude, name)
     VALUES ($1, $2, 'x', true, $3::jsonb, 1, 2, $1)`, [id, owner, JSON.stringify({ mac, provider: 'ambient' })]);
  const claim = (id: string, mac: string) => sql.query(
    `INSERT INTO website_station_device_claims (device_hash, station_id, provider, status, attempt) VALUES ($1, $2, 'ambient', 'accepted', $3)`,
    [deviceHash(SALT, 'ambient', canonicalDeviceId(mac)), id, 'a'.repeat(32)]);

  it('with website claims, a claimed row whose stored value is not a MAC holds nothing; a legacy spelling still holds', async () => {
    await station('pws-00000000000000b1', 'owner-b', 'aa:bb:cc:dd:ee:ffg');
    await sql.query(`INSERT INTO website_station_device_claims (device_hash, station_id, provider, status, attempt) VALUES ($1, 'pws-00000000000000b1', 'ambient', 'accepted', $2)`,
      ['b'.repeat(64), 'a'.repeat(32)]);
    expect((await registerWeb('pws-00000000000000a1', 'owner-a', {}, [MAC])).status).toBe(201);
    await sql.query('TRUNCATE weather_stations CASCADE');
    await sql.query('TRUNCATE website_station_device_claims');
    await station('pws-00000000000000b2', 'owner-b', 'AA BB CC DD EE FF');
    await claim('pws-00000000000000b2', 'AA BB CC DD EE FF');
    const held = await registerWeb('pws-00000000000000a2', 'owner-a', {}, [MAC]);
    expect(held.status).toBe(409);
    expect(held.body.error).toBe('MAC_TAKEN');
  });

  it('race: a device change holding the station row makes a claim made meanwhile see the new device', async () => {
    const S = 'pws-00000000000000c1';
    const A = 'aa:bb:cc:dd:ee:01';
    const B = 'aa:bb:cc:dd:ee:02';
    await station(S, 'owner-a', A);
    let recheck: Promise<unknown> | null = null;
    let settled = false;
    let settledBeforeCommit: boolean | null = null;
    // Right after the registration has read the (empty) claims, automatic
    // registration reserves device A and re-reads the station.
    const hook = async (text: string) => {
      if (text !== STATION_DEVICE_STATE_SQL || recheck) return;
      await claim(S, A);
      recheck = sql.query(STATION_DEVICE_RECHECK_SQL, [S]).then(r => r.rows[0]?.mac);
      recheck.then(() => { settled = true; }, () => { settled = true; });
      await new Promise(resolve => setTimeout(resolve, 300));
      settledBeforeCommit = settled;
    };
    const changed = await registerWeb(S, 'owner-a', { mac: B }, [A, B], hook);
    expect(changed.status).toBe(201);
    // The re-read waited for the registration's commit, then saw B, not A.
    expect(settledBeforeCommit).toBe(false);
    expect(canonicalDeviceId(await recheck)).toBe(canonicalDeviceId(B));
  });

  it('race: a claim committed while the registration waits for the station row is seen, and the device change is refused', async () => {
    const S = 'pws-00000000000000d1';
    const A = 'aa:bb:cc:dd:ee:01';
    const B = 'aa:bb:cc:dd:ee:02';
    await station(S, 'owner-a', A);
    // Automatic registration's re-read holds the row (its FOR UPDATE).
    const holder = await sql.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM weather_stations WHERE station_id = $1 FOR UPDATE', [S]);
      // The registration starts and waits for the row.
      const changing = registerWeb(S, 'owner-a', { mac: B }, [A, B]);
      await new Promise(resolve => setTimeout(resolve, 300));
      // Meanwhile the claim on A is committed, then the row is let go.
      await claim(S, A);
      await holder.query('COMMIT');
      const result = await changing;
      expect(result.status).toBe(409);
      expect(result.body.error).toBe('DEVICE_CHANGE_REFUSED');
    } finally {
      holder.release();
    }
    const stored = (await sql.query(`SELECT metadata->>'mac' AS mac FROM weather_stations WHERE station_id = $1`, [S])).rows[0].mac;
    expect(stored).toBe(A);
  });

  it('a device claimed by a station whose stored MAC was set aside is held against other stations', async () => {
    await sql.query(
      `INSERT INTO weather_stations (station_id, owner_address, location, is_active, metadata, latitude, longitude, name)
       VALUES ('pws-00000000000000e1', 'owner-b', 'x', true, $1::jsonb, 1, 2, 'e1')`,
      [JSON.stringify({ mac_invalid: 'aa:bb:cc:dd:ee:ffg', provider: 'ambient' })]);
    await claim('pws-00000000000000e1', MAC);
    const taken = await registerWeb('pws-00000000000000e2', 'owner-a', {}, [MAC]);
    expect(taken.status).toBe(409);
    expect(taken.body.error).toBe('MAC_TAKEN');
    // The claimed station re-enters its device.
    expect((await registerWeb('pws-00000000000000e1', 'owner-b', {}, [MAC])).status).toBe(201);
  });

  it.each([
    ['still in mac', { mac: 'aa:bb:cc:dd:ee:ffg' }],
    ['moved to mac_invalid', { mac_invalid: 'aa:bb:cc:dd:ee:ffg' }],
  ])('a legacy on-chain station whose stored value is malformed (%s) keeps holding the device it matched', async (_label, meta) => {
    await sql.query(
      `INSERT INTO weather_stations (station_id, owner_address, location, is_active, metadata, latitude, longitude, name)
       VALUES ('pws-00000000000000f1', 'owner-b', 'x', true, $1::jsonb, 1, 2, 'f1')`,
      [JSON.stringify({ ...meta, provider: 'ambient' })]);
    await sql.query(`INSERT INTO website_station_chain_registrations (station_id, status) VALUES ('pws-00000000000000f1', 'on_chain')`);
    const taken = await registerWeb('pws-00000000000000f2', 'owner-a', {}, [MAC]);
    expect(taken.status).toBe(409);
    expect(taken.body.error).toBe('MAC_TAKEN');
    // Not on chain: a malformed value holds nothing.
    await sql.query(`UPDATE website_station_chain_registrations SET status = 'db_only' WHERE station_id = 'pws-00000000000000f1'`);
    expect((await registerWeb('pws-00000000000000f3', 'owner-a', {}, [MAC])).status).toBe(201);
  });

  // Recovery of an expired claim, end to end: the registrar is asked, the claim
  // is released only when it holds nothing, and only then does the device
  // change go through registration.
  const OWNER_0X = `0x${'ab'.repeat(20)}`;
  const recoveryDeps = (answer: { status: number; state?: string }) => ({
    pool: sql as any,
    config: {
      chain: { chainId: '888', networkId: 'testnet' }, registrarUrl: new URL('http://registrar.internal:8095'),
      sharedSecret: 's'.repeat(40), deviceSalt: SALT,
    },
    transport: async (req: { url: URL }) => ({
      status: answer.status, retryAfter: null,
      body: answer.state
        ? { ok: true, data: { stationId: req.url.pathname.split('/').pop(), status: answer.state } }
        : { ok: false, error: { code: answer.status === 404 ? 'NOT_REQUESTED' : 'X' } },
    }),
  });
  async function expiredClaim(id: string, mac: string, status: 'pending' | 'accepted', age: string) {
    await sql.query(
      `INSERT INTO website_station_device_claims (device_hash, station_id, provider, status, attempt, updated_at)
       VALUES ($1, $2, 'ambient', $3, $4, now() - $5::interval)`,
      [deviceHash(SALT, 'ambient', canonicalDeviceId(mac)), id, status, 'c'.repeat(32), age]);
  }

  it.each([['pending', '11 minutes'], ['accepted', '8 days']] as const)(
    'an expired %s claim the registrar does not hold is released, then the device change goes through', async (status, age) => {
      const S = 'pws-00000000000000a9';
      const A = 'aa:bb:cc:dd:ee:01';
      const B = 'aa:bb:cc:dd:ee:02';
      await station(S, OWNER_0X, A);
      await expiredClaim(S, A, status, age);
      const before = await registerWeb(S, OWNER_0X, { mac: B }, [A, B]);
      expect(before.status).toBe(409);
      expect(before.body.error).toBe('DEVICE_CHANGE_REFUSED');
      expect(await releaseStaleStationClaim(recoveryDeps({ status: 404 }), OWNER_0X, S)).toBe('released');
      const after = await registerWeb(S, OWNER_0X, { mac: B }, [A, B]);
      expect(after.status).toBe(201);
      expect((await sql.query(`SELECT metadata->>'mac' AS mac FROM weather_stations WHERE station_id = $1`, [S])).rows[0].mac).toBe(B);
    });

  it('an expired claim the registrar still holds is kept (refreshed), and the device change stays refused', async () => {
    const S = 'pws-00000000000000aa';
    const A = 'aa:bb:cc:dd:ee:03';
    const B = 'aa:bb:cc:dd:ee:04';
    await station(S, OWNER_0X, A);
    await expiredClaim(S, A, 'accepted', '8 days');
    expect(await releaseStaleStationClaim(recoveryDeps({ status: 200, state: 'held' }), OWNER_0X, S)).toBe('held');
    expect(await releaseStaleStationClaim(recoveryDeps({ status: 404 }), OWNER_0X, S)).toBe('current');
    const refused = await registerWeb(S, OWNER_0X, { mac: B }, [A, B]);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('DEVICE_CHANGE_REFUSED');
  });
});
