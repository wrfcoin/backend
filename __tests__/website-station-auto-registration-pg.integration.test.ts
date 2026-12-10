/**
 * Automatic website station registration: migration 0048 and every SQL
 * statement of website-station-auto-registration.ts, run against a real
 * database. Skipped unless MOBILE_STATION_PG_URL points at a THROWAWAY database
 * (never the live backend DB); the test builds its own per-process schema and
 * drops it. weather_stations and station_provider_credentials are STUB tables
 * with the columns the statements use; migrations 0045 and 0048 are the real
 * files. MOBILE_STATION_REQUIRE_PG=1 (set by CI) turns a missing URL into a
 * failure. Made-up wallets, stations, devices and positions only.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { buildStationOwnershipMessage } from '../shared/mobile-station-messages';
import { submitOwnershipProof } from '../server/services/website-station-chain-registration';
import {
  ACCEPT_CLAIM_SQL,
  CLAIM_DEVICE_SQL,
  requestAutoRegistration,
  type RegistrarResponse,
} from '../server/services/website-station-auto-registration';

const url = process.env.MOBILE_STATION_PG_URL;
const d = url ? describe : describe.skip;

if (!url && process.env.MOBILE_STATION_REQUIRE_PG === '1') {
  it('MOBILE_STATION_PG_URL is required when MOBILE_STATION_REQUIRE_PG=1', () => {
    throw new Error('real-Postgres automatic registration cases would have been skipped');
  });
}

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const RUN_ID = crypto.randomUUID();
let counter = 0;
function wallet() {
  const key = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, crypto.createHash('sha256').update(`${RUN_ID}:${counter++}`).digest()]),
    format: 'der', type: 'pkcs8',
  });
  const spki = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }) as Buffer;
  const publicKey = spki.subarray(spki.length - 32).toString('hex');
  const address = `0x${crypto.createHash('sha3-256').update(Buffer.from(publicKey, 'hex')).digest('hex').slice(0, 40)}`;
  return { publicKey, address, sign: (m: Buffer) => crypto.sign(null, m, key).toString('hex') };
}
const neutralId = () => `pws-${crypto.randomBytes(8).toString('hex')}`;
const CHAIN = { chainId: '888', networkId: 'testnet' };
const read = (name: string) => fs.readFileSync(path.join(__dirname, '../drizzle/migrations', name), 'utf8');
const MIGRATION_0045 = read('0045_website_station_chain_registrations.sql');
const MIGRATION_0048 = read('0048_website_station_device_claims.sql');
const IP = '203.0.113.9';

d('automatic website station registration against real Postgres', () => {
  const schema = `website_station_auto_${process.pid}`;
  let admin: Pool;
  let pool: Pool;
  const sent: string[] = [];
  const transport = async (req: { body?: string }): Promise<RegistrarResponse> => {
    sent.push(req.body ?? '');
    const id = JSON.parse(req.body ?? '{}').row?.station_id;
    return { status: 202, retryAfter: null, body: { ok: true, data: { stationId: id, status: 'held', releaseAt: '2026-12-11T00:00:00.000Z' } } };
  };
  const deps = () => ({
    pool: pool as any,
    transport,
    verifiers: new Map([['ambient', async () => ({ kind: 'fresh' as const, ageMinutes: 3 })]]),
    config: { chain: CHAIN, registrarUrl: new URL('http://registrar.internal:8095'), sharedSecret: 's'.repeat(40), deviceSalt: 'salt-0123456789abcdef' },
  });

  beforeAll(async () => {
    admin = new Pool({ connectionString: url, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await pool.query(`CREATE TABLE weather_stations (
      id serial PRIMARY KEY,
      station_id text NOT NULL UNIQUE,
      owner_address text NOT NULL,
      location text NOT NULL,
      is_active boolean DEFAULT true NOT NULL,
      metadata jsonb,
      latitude double precision,
      longitude double precision)`);
    await pool.query(`CREATE TABLE station_provider_credentials (
      id serial PRIMARY KEY,
      station_id text NOT NULL REFERENCES weather_stations(station_id) ON DELETE CASCADE,
      provider text NOT NULL DEFAULT 'ambient',
      encrypted_api_key text NOT NULL, key_iv text NOT NULL, key_tag text NOT NULL,
      encrypted_app_key text, app_iv text, app_tag text,
      UNIQUE (station_id, provider))`);
    await pool.query(MIGRATION_0045);
    await pool.query(MIGRATION_0048);
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  async function station(w: ReturnType<typeof wallet>, mac: string, metadata: Record<string, unknown> = {}) {
    const id = neutralId();
    await pool.query(
      `INSERT INTO weather_stations (station_id, owner_address, location, metadata, latitude, longitude)
       VALUES ($1, $2, 'fixture', $3::jsonb, $4, $5)`,
      [id, w.address, JSON.stringify({ ingestionStatus: 'active', mac, ...metadata }), 10 + 1 / 3, -(20 + 2 / 3)],
    );
    await pool.query(
      `INSERT INTO station_provider_credentials (station_id, provider, encrypted_api_key, key_iv, key_tag, encrypted_app_key, app_iv, app_tag)
       VALUES ($1, $2, 'enc-api', 'iv1', 'tag1', 'enc-app', 'iv2', 'tag2')`, [id, metadata.provider ?? 'ambient']);
    const proof = {
      owner_pubkey: w.publicKey,
      owner_signature: w.sign(buildStationOwnershipMessage({ ...CHAIN, stationId: id, ownerAddress: w.address })),
    };
    expect((await submitOwnershipProof(pool as any, w.address, id, proof, CHAIN)).status).toBe(200);
    return id;
  }

  it('migration 0048 is rerunnable and its constraints hold', async () => {
    await pool.query(MIGRATION_0048);
    await expect(pool.query(CLAIM_DEVICE_SQL, ['not-hex', neutralId(), 'ambient'])).rejects.toThrow(/device_hash/);
    await expect(pool.query(CLAIM_DEVICE_SQL, ['a'.repeat(64), 'my-backyard', 'ambient'])).rejects.toThrow(/station_id/);
    await expect(pool.query(CLAIM_DEVICE_SQL, ['b'.repeat(64), neutralId(), 'Ambient Weather'])).rejects.toThrow(/provider/);
    await expect(pool.query(
      `INSERT INTO website_station_device_claims (device_hash, station_id, provider, status) VALUES ($1, $2, 'ambient', 'done')`,
      ['e'.repeat(64), neutralId()])).rejects.toThrow(/status/);
    const id = neutralId();
    expect((await pool.query(CLAIM_DEVICE_SQL, ['c'.repeat(64), id, 'ambient'])).rows).toEqual([{ station_id: id }]);
    expect((await pool.query(CLAIM_DEVICE_SQL, ['c'.repeat(64), neutralId(), 'ambient'])).rows).toEqual([]);
    // Its own claim again: still its own.
    expect((await pool.query(CLAIM_DEVICE_SQL, ['c'.repeat(64), id, 'ambient'])).rows).toEqual([{ station_id: id }]);
  });

  const age = (hash: string, interval: string) =>
    pool.query(`UPDATE website_station_device_claims SET updated_at = now() - $2::interval WHERE device_hash = $1`, [hash, interval]);
  const claim = (hash: string, id: string) => pool.query(CLAIM_DEVICE_SQL, [hash, id, 'ambient']).then((r) => r.rows);

  it('a pending claim expires after an hour; an accepted one only while its station exists and is not on chain', async () => {
    const w = wallet();
    // Pending: fresh holds, an hour old can be taken over.
    const p = crypto.randomBytes(32).toString('hex');
    const a = await station(w, 'AA:00:00:00:00:01');
    const b = await station(w, 'AA:00:00:00:00:02');
    expect(await claim(p, a)).toEqual([{ station_id: a }]);
    expect(await claim(p, b)).toEqual([]);
    await age(p, '61 minutes');
    expect(await claim(p, b)).toEqual([{ station_id: b }]);

    // Accepted: holds for 7 days, then frees only while the station exists and is not on chain.
    const q = crypto.randomBytes(32).toString('hex');
    expect(await claim(q, a)).toEqual([{ station_id: a }]);
    await pool.query(ACCEPT_CLAIM_SQL, [q, a]);
    await age(q, '2 hours');
    expect(await claim(q, b)).toEqual([]);
    await age(q, '8 days');
    await pool.query(`UPDATE website_station_chain_registrations SET status = 'on_chain' WHERE station_id = $1`, [a]);
    expect(await claim(q, b)).toEqual([], 'on chain: never');
    await pool.query(`UPDATE website_station_chain_registrations SET status = 'db_only' WHERE station_id = $1`, [a]);
    expect(await claim(q, b)).toEqual([{ station_id: b }]);
    // Taken over: pending again for the new station.
    expect((await pool.query('SELECT status FROM website_station_device_claims WHERE device_hash = $1', [q])).rows)
      .toEqual([{ status: 'pending' }]);

    // An accepted claim of a DELETED station never expires.
    const r = crypto.randomBytes(32).toString('hex');
    const c = await station(w, 'AA:00:00:00:00:03');
    expect(await claim(r, c)).toEqual([{ station_id: c }]);
    await pool.query(ACCEPT_CLAIM_SQL, [r, c]);
    await pool.query('DELETE FROM weather_stations WHERE station_id = $1', [c]);
    await age(r, '30 days');
    expect(await claim(r, b)).toEqual([]);
  });

  it('a registrar refusal releases the claim in the real table', async () => {
    const w = wallet();
    const id = await station(w, 'AA:BB:CC:00:00:09');
    const refusing = async (): Promise<RegistrarResponse> =>
      ({ status: 429, retryAfter: null, body: { error: { code: 'DAILY_TOTAL' } } });
    const result = await requestAutoRegistration({ ...deps(), transport: refusing }, w.address, id, IP);
    expect((result.body as any).error.code).toBe('DAILY_TOTAL');
    expect((await pool.query('SELECT 1 FROM website_station_device_claims WHERE station_id = $1', [id])).rows).toEqual([]);
  });

  it('a waiting station is sent once; the same device under another station is refused', async () => {
    const w = wallet();
    const id = await station(w, 'AA:BB:CC:00:00:01');
    const first = await requestAutoRegistration(deps(), w.address, id, IP);
    expect(first.status).toBe(202);
    const other = wallet();
    const id2 = await station(other, 'aa-bb-cc-00-00-01');
    const second = await requestAutoRegistration(deps(), other.address, id2, IP);
    expect((second.body as any).error.code).toBe('DUPLICATE_DEVICE');
    // The claim survives the station being deleted: no second automatic registration.
    await pool.query('DELETE FROM weather_stations WHERE station_id = $1', [id]);
    expect((await requestAutoRegistration(deps(), other.address, id2, IP)).status).toBe(409);
    expect(sent).toHaveLength(1);
  });

  it('a device the chain sync shows on chain under another station is refused', async () => {
    const w = wallet();
    const onChain = neutralId();
    await pool.query(
      `INSERT INTO weather_stations (station_id, owner_address, location, metadata) VALUES ($1, $2, 'fixture', $3::jsonb)`,
      [onChain, w.address, JSON.stringify({ mac: 'AA:BB:CC:00:00:02' })],
    );
    await pool.query(
      `INSERT INTO website_station_chain_registrations (station_id, owner_address, status) VALUES ($1, $2, 'on_chain')`,
      [onChain, w.address],
    );
    const id = await station(w, 'aabbcc000002');
    const result = await requestAutoRegistration(deps(), w.address, id, IP);
    expect((result.body as any).error.code).toBe('DUPLICATE_DEVICE');
    // The same device id under ANOTHER provider is a different device.
    const eco = await station(w, 'aabbcc000002', { provider: 'ecowitt' });
    const ecoDeps = { ...deps(), verifiers: new Map([['ecowitt', async () => ({ kind: 'fresh' as const, ageMinutes: 1 })]]) };
    expect((await requestAutoRegistration(ecoDeps, w.address, eco, IP)).status).toBe(202);
  });

  it('only a waiting, neutral, owned station with active ingestion is a candidate', async () => {
    const w = wallet();
    const id = await station(w, 'AA:BB:CC:00:00:03');
    const thief = wallet();
    expect((await requestAutoRegistration(deps(), thief.address, id, IP)).status).toBe(409);
    await pool.query(`UPDATE weather_stations SET metadata = metadata || '{"ingestionStatus":"paused"}' WHERE station_id = $1`, [id]);
    expect(((await requestAutoRegistration(deps(), w.address, id, IP)).body as any).error.code).toBe('NOT_READY');
    await pool.query(`UPDATE weather_stations SET metadata = metadata || '{"ingestionStatus":"active"}' WHERE station_id = $1`, [id]);
    await pool.query(`UPDATE website_station_chain_registrations SET status = 'on_chain' WHERE station_id = $1`, [id]);
    expect(((await requestAutoRegistration(deps(), w.address, id, IP)).body as any).error.code).toBe('NOT_READY');
  });
});
