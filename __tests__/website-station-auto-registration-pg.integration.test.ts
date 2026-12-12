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
  ACCEPT_STATION_CLAIMS_SQL,
  DROP_EXPIRED_CLAIM_SQL,
  INSERT_CLAIM_SQL,
  RELEASE_CLAIM_SQL,
  SELECT_CLAIM_SQL,
  SELECT_STATION_OTHER_CLAIM_SQL,
  TAKE_OVER_CLAIM_SQL,
  deviceHash,
  releaseStaleStationClaim,
  requestAutoRegistration,
  withStationClaimLock,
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

  const att = () => crypto.randomBytes(16).toString('hex');
  const insert = (hash: string, id: string, attempt = att()) =>
    pool.query(INSERT_CLAIM_SQL, [hash, id, 'ambient', attempt]).then((r) => r.rows);
  const age = (hash: string, interval: string) =>
    pool.query(`UPDATE website_station_device_claims SET updated_at = now() - $2::interval WHERE device_hash = $1`, [hash, interval]);
  const expiry = (hash: string) => pool.query(SELECT_CLAIM_SQL, [hash]).then((r) => r.rows[0]);

  it('migration 0048 is rerunnable and its constraints hold', async () => {
    await pool.query(MIGRATION_0048);
    await expect(insert('not-hex', neutralId())).rejects.toThrow(/device_hash/);
    await expect(insert('a'.repeat(64), 'my-backyard')).rejects.toThrow(/station_id/);
    await expect(pool.query(INSERT_CLAIM_SQL, ['b'.repeat(64), neutralId(), 'Ambient Weather', att()])).rejects.toThrow(/provider/);
    await expect(insert('d'.repeat(64), neutralId(), 'short')).rejects.toThrow(/attempt/);
    const a = att();
    expect(await insert('c'.repeat(64), neutralId(), a)).toEqual([{ attempt: a }]);
    expect(await insert('c'.repeat(64), neutralId())).toEqual([]);
  });

  it('accept, release and take-over are fenced on the attempt', async () => {
    const hash = crypto.randomBytes(32).toString('hex');
    const a = att();
    const b = att();
    await insert(hash, neutralId(), a);
    expect((await pool.query(ACCEPT_CLAIM_SQL, [hash, b])).rows).toEqual([]);
    await pool.query(RELEASE_CLAIM_SQL, [hash, b]);
    expect(await expiry(hash)).toMatchObject({ attempt: a, status: 'pending' });
    const winner = neutralId();
    // Not expired yet: nobody takes it.
    expect((await pool.query(TAKE_OVER_CLAIM_SQL, [hash, winner, 'ambient', b, a, 'pending'])).rows).toEqual([]);
    await age(hash, '11 minutes');
    expect((await pool.query(TAKE_OVER_CLAIM_SQL, [hash, winner, 'ambient', b, a, 'accepted'])).rows).toEqual([]);
    expect((await pool.query(TAKE_OVER_CLAIM_SQL, [hash, winner, 'ambient', b, a, 'pending'])).rows).toEqual([{ attempt: b }]);
    await age(hash, '11 minutes');
    expect((await pool.query(TAKE_OVER_CLAIM_SQL, [hash, neutralId(), 'ambient', att(), a, 'pending'])).rows).toEqual([]);
    await pool.query(RELEASE_CLAIM_SQL, [hash, a]);
    expect((await pool.query(ACCEPT_CLAIM_SQL, [hash, a])).rows).toEqual([]);
    expect(await expiry(hash)).toMatchObject({ station_id: winner, attempt: b, status: 'pending' });
    await pool.query(ACCEPT_CLAIM_SQL, [hash, b]);
    await pool.query(RELEASE_CLAIM_SQL, [hash, b]);
    expect(await expiry(hash)).toMatchObject({ status: 'accepted' });
  });

  it('a pending claim expires after 10 minutes; an accepted one only while its station exists and is not on chain', async () => {
    const w = wallet();
    const p = crypto.randomBytes(32).toString('hex');
    const a = await station(w, 'AA:00:00:00:00:01');
    await insert(p, a);
    expect(await expiry(p)).toMatchObject({ pending_expired: false, accepted_expired: false });
    await age(p, '11 minutes');
    expect(await expiry(p)).toMatchObject({ pending_expired: true });
    const q = crypto.randomBytes(32).toString('hex');
    const qa = att();
    await pool.query('DELETE FROM website_station_device_claims WHERE device_hash = $1', [p]);
    await insert(q, a, qa);
    await pool.query(ACCEPT_CLAIM_SQL, [q, qa]);
    await age(q, '2 hours');
    expect(await expiry(q)).toMatchObject({ pending_expired: false, accepted_expired: false });
    await age(q, '8 days');
    await pool.query(`UPDATE website_station_chain_registrations SET status = 'on_chain' WHERE station_id = $1`, [a]);
    expect(await expiry(q)).toMatchObject({ accepted_expired: false });
    await pool.query(`UPDATE website_station_chain_registrations SET status = 'db_only' WHERE station_id = $1`, [a]);
    expect(await expiry(q)).toMatchObject({ accepted_expired: true });
    await pool.query('DELETE FROM weather_stations WHERE station_id = $1', [a]);
    expect(await expiry(q)).toMatchObject({ accepted_expired: false });
  });

  it('race: a stale-claim recovery during an automatic registration of the same station answers busy and deletes nothing', async () => {
    const w = wallet();
    const id = await station(w, 'AA:00:00:00:0C:01');
    const hash = deviceHash('salt-0123456789abcdef', 'ambient', 'aa0000000c01');
    const a = att();
    await insert(hash, id, a);
    await pool.query(ACCEPT_CLAIM_SQL, [hash, a]);
    await age(hash, '8 days');
    const notRequested = { status: 404, retryAfter: null, body: { ok: false, error: { code: 'NOT_REQUESTED' } } } as RegistrarResponse;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let posted!: () => void;
    const sending = new Promise<void>((resolve) => { posted = resolve; });
    // The retry: nothing held yet, so it takes the expired claim over, then its send is held open.
    const retryTransport = async (req: any): Promise<RegistrarResponse> => {
      if (req.method === 'GET') return notRequested;
      posted();
      await gate;
      return { status: 202, retryAfter: null, body: { ok: true, data: { stationId: id, status: 'held', releaseAt: '2026-12-11T00:00:00.000Z' } } };
    };
    const retry = requestAutoRegistration({ ...deps(), transport: retryTransport }, w.address, id, IP);
    try {
      await sending;
      // Recovery while the retry holds the station's lock: bounded wait, then busy.
      const recoveryDeps = { ...deps(), transport: async () => notRequested };
      const started = Date.now();
      expect(await releaseStaleStationClaim(recoveryDeps, w.address, id)).toBe('busy');
      expect(Date.now() - started).toBeLessThan(10_000);
      // Nothing was deleted: the retry's claim is still there.
      expect(await expiry(hash)).toMatchObject({ station_id: id });
      // A second request for the same station is not queued either.
      const second = await requestAutoRegistration({ ...deps(), transport: retryTransport }, w.address, id, IP);
      expect((second.body as any).error.code).toBe('REQUEST_IN_PROGRESS');
    } finally {
      open();
    }
    expect((await retry).status).toBe(202);
    // Afterwards recovery runs: the claim is the retry's fresh accepted one, so it is kept.
    expect(await releaseStaleStationClaim({ ...deps(), transport: async () => notRequested }, w.address, id)).toBe('current');
    expect(await expiry(hash)).toMatchObject({ station_id: id, status: 'accepted', accepted_expired: false });
  });

  it('lock holders are capped below the pool: N+1 concurrent operations on distinct stations never deadlock, the extra one is refused at once', async () => {
    const saved = process.env.STATION_CLAIM_LOCK_MAX_HOLDERS;
    process.env.STATION_CLAIM_LOCK_MAX_HOLDERS = '2';
    // A pool of 3: three lock holders would take every connection and leave none for their work.
    const small = new Pool({ connectionString: url, max: 3, connectionTimeoutMillis: 3000, options: `-c search_path=${schema}` });
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) ids.push(await station(wallet(), `AA:00:00:00:0D:0${i}`));
    const owners = (await pool.query('SELECT station_id, owner_address FROM weather_stations WHERE station_id = ANY($1)', [ids])).rows;
    const ownerOf = (id: string) => owners.find((r: any) => r.station_id === id).owner_address;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let sends = 0;
    const held = async (req: any): Promise<RegistrarResponse> => {
      if (req.method === 'GET') return { status: 404, retryAfter: null, body: { ok: false, error: { code: 'NOT_REQUESTED' } } };
      sends += 1;
      await gate;
      const id = JSON.parse(req.body ?? '{}').row?.station_id;
      return { status: 202, retryAfter: null, body: { ok: true, data: { stationId: id, status: 'held', releaseAt: '2026-12-11T00:00:00.000Z' } } };
    };
    const run = (id: string) => requestAutoRegistration({ ...deps(), pool: small as any, transport: held }, ownerOf(id), id, IP);
    try {
      const first = [run(ids[0]), run(ids[1])];
      // Both holders reach the registrar (their work got connections: no deadlock).
      for (let i = 0; i < 500 && sends < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(sends).toBe(2);
      // The third, on its own station, is refused at once.
      const started = Date.now();
      const third = await run(ids[2]);
      expect(Date.now() - started).toBeLessThan(1000);
      expect((third.body as any).error.code).toBe('REQUEST_IN_PROGRESS');
      // So is a recovery while the cap is full.
      expect(await releaseStaleStationClaim({ ...deps(), pool: small as any }, ownerOf(ids[2]), ids[2])).toBe('busy');
      open();
      expect((await Promise.all(first)).map((r) => r.status)).toEqual([202, 202]);
      // With the holders gone, the third goes through.
      expect((await run(ids[2])).status).toBe(202);
    } finally {
      open();
      if (saved === undefined) delete process.env.STATION_CLAIM_LOCK_MAX_HOLDERS; else process.env.STATION_CLAIM_LOCK_MAX_HOLDERS = saved;
      await small.end();
    }
  });

  it('the station claim lock ends with its transaction, even when the work fails', async () => {
    const id = neutralId();
    await expect(withStationClaimLock(pool as any, id, { wait: false }, async () => { throw new Error('work failed'); }, () => 'busy'))
      .rejects.toThrow('work failed');
    // Free again at once, for another connection.
    expect(await withStationClaimLock(pool as any, id, { wait: false }, async () => 'ran', () => 'busy')).toBe('ran');
    // And while held, another holder is told busy.
    const inner = await withStationClaimLock(pool as any, id, { wait: false },
      () => withStationClaimLock(pool as any, id, { wait: false }, async () => 'ran', () => 'busy'), () => 'outer busy');
    expect(inner).toBe('busy');
  });

  it('a take-over read before its holder accepted or refreshed the claim changes nothing', async () => {
    const w = wallet();
    const id = await station(w, 'AA:00:00:00:0A:01');
    for (const [status, ttl] of [['pending', '11 minutes'], ['accepted', '8 days']] as const) {
      const hash = crypto.randomBytes(32).toString('hex');
      const a = att();
      await pool.query('DELETE FROM website_station_device_claims WHERE station_id = $1', [id]);
      await insert(hash, id, a);
      if (status === 'accepted') await pool.query(ACCEPT_CLAIM_SQL, [hash, a]);
      await age(hash, ttl);
      const seen = await expiry(hash);
      expect(seen.pending_expired || seen.accepted_expired).toBe(true);
      // The holder accepts (or refreshes) after the read, with the same attempt.
      expect((await pool.query(ACCEPT_CLAIM_SQL, [hash, a])).rows).toEqual([{ attempt: a }]);
      const rival = neutralId();
      expect((await pool.query(TAKE_OVER_CLAIM_SQL, [hash, rival, 'ambient', att(), seen.attempt, seen.status])).rows).toEqual([]);
      expect((await pool.query(DROP_EXPIRED_CLAIM_SQL, [hash, seen.attempt, seen.status])).rows).toEqual([]);
      expect(await expiry(hash)).toMatchObject({ station_id: id, attempt: a, status: 'accepted' });
    }
  });

  it('one claim per station; status reconciliation touches only that claim', async () => {
    const w = wallet();
    const id = await station(w, 'AA:00:00:00:0B:01');
    const d1 = crypto.randomBytes(32).toString('hex');
    const d2 = crypto.randomBytes(32).toString('hex');
    const a = att();
    expect(await insert(d1, id, a)).toEqual([{ attempt: a }]);
    expect(await insert(d2, id)).toEqual([]);
    expect((await pool.query(SELECT_STATION_OTHER_CLAIM_SQL, [id, d2])).rows).toMatchObject([{ device_hash: d1, attempt: a }]);
    expect((await pool.query(SELECT_STATION_OTHER_CLAIM_SQL, [id, d1])).rows).toEqual([]);
    // Another station's expired claim cannot be taken over by a station that already holds one.
    const other = neutralId();
    const d3 = crypto.randomBytes(32).toString('hex');
    const c = att();
    await insert(d3, other, c);
    await age(d3, '11 minutes');
    await expect(pool.query(TAKE_OVER_CLAIM_SQL, [d3, id, 'ambient', att(), c, 'pending'])).rejects.toMatchObject({ code: '23505' });
    expect((await pool.query(ACCEPT_STATION_CLAIMS_SQL, [id, d1, att()])).rows).toEqual([]);
    expect((await pool.query(ACCEPT_STATION_CLAIMS_SQL, [id, d1, a])).rows).toEqual([{ device_hash: d1 }]);
    // Dropping the earlier claim needs it expired and unchanged.
    expect((await pool.query(DROP_EXPIRED_CLAIM_SQL, [d1, a, 'accepted'])).rows).toEqual([]);
    await age(d1, '8 days');
    expect((await pool.query(DROP_EXPIRED_CLAIM_SQL, [d1, a, 'pending'])).rows).toEqual([]);
    expect((await pool.query(DROP_EXPIRED_CLAIM_SQL, [d1, a, 'accepted'])).rows).toEqual([{ device_hash: d1 }]);
    expect(await insert(d2, id)).toHaveLength(1);
  });

  it('concurrent: the holder accepting and five stale take-overs race; exactly one outcome lands', async () => {
    for (let round = 0; round < 10; round += 1) {
      const hash = crypto.randomBytes(32).toString('hex');
      const holder = neutralId();
      const a = att();
      await insert(hash, holder, a);
      await age(hash, '11 minutes');
      const rivals = Array.from({ length: 5 }, () => ({ id: neutralId(), attempt: att() }));
      const [accepted, ...taken] = await Promise.all([
        pool.query(ACCEPT_CLAIM_SQL, [hash, a]).then((r) => r.rows.length),
        ...rivals.map((r) => pool.query(TAKE_OVER_CLAIM_SQL, [hash, r.id, 'ambient', r.attempt, a, 'pending']).then((x) => x.rows.length)),
      ]);
      const wins = taken.reduce((n, x) => n + x, 0) + accepted;
      expect(wins).toBe(1);
      const final = await expiry(hash);
      if (accepted === 1) expect(final).toMatchObject({ station_id: holder, attempt: a, status: 'accepted' });
      else {
        const winner = rivals[taken.indexOf(1)];
        expect(final).toMatchObject({ station_id: winner.id, attempt: winner.attempt, status: 'pending' });
      }
    }
  });

  it('concurrent requests for one device under two stations: exactly one reaches the registrar', async () => {
    const w = wallet();
    const other = wallet();
    const id1 = await station(w, 'AA:BB:CC:00:00:77');
    const id2 = await station(other, 'aa-bb-cc-00-00-77');
    let posts = 0;
    const slow = async (req: { method?: string; body?: string }): Promise<RegistrarResponse> => {
      if (req.method === 'GET') return { status: 404, retryAfter: null, body: null };
      posts += 1;
      await new Promise((r) => setTimeout(r, 50));
      const id = JSON.parse(req.body ?? '{}').row?.station_id;
      return { status: 202, retryAfter: null, body: { ok: true, data: { stationId: id, status: 'held', releaseAt: '2026-12-11T00:00:00.000Z' } } };
    };
    const results = await Promise.all([
      requestAutoRegistration({ ...deps(), transport: slow }, w.address, id1, IP),
      requestAutoRegistration({ ...deps(), transport: slow }, other.address, id2, IP),
      requestAutoRegistration({ ...deps(), transport: slow }, w.address, id1, IP),
    ]);
    expect(posts).toBe(1);
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    const codes = results.filter((r) => r.status !== 202).map((r) => (r.body as any).error.code);
    expect(codes.every((c) => ['DUPLICATE_DEVICE', 'REQUEST_IN_PROGRESS'].includes(c))).toBe(true);
    const claims = (await pool.query(
      'SELECT station_id, status FROM website_station_device_claims WHERE station_id = ANY($1)', [[id1, id2]])).rows;
    expect(claims).toHaveLength(1);
    expect(claims[0].status).toBe('accepted');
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
    // The same device under ANOTHER provider is the same physical device: refused too.
    const eco = await station(w, 'aabbcc000002', { provider: 'ecowitt' });
    const ecoDeps = { ...deps(), verifiers: new Map([['ecowitt', async () => ({ kind: 'fresh' as const, ageMinutes: 1 })]]) };
    expect(((await requestAutoRegistration(ecoDeps, w.address, eco, IP)).body as any).error.code).toBe('DUPLICATE_DEVICE');
  });

  it('a legacy on-chain station whose stored value is malformed keeps holding the device it matched', async () => {
    const w = wallet();
    for (const meta of [{ mac: 'AA:BB:CC:00:00:0Fg' }, { mac_invalid: 'AA:BB:CC:00:00:0Fg' }]) {
      const onChain = neutralId();
      await pool.query(
        `INSERT INTO weather_stations (station_id, owner_address, location, metadata) VALUES ($1, $2, 'fixture', $3::jsonb)`,
        [onChain, w.address, JSON.stringify(meta)],
      );
      await pool.query(
        `INSERT INTO website_station_chain_registrations (station_id, owner_address, status) VALUES ($1, $2, 'on_chain')`,
        [onChain, w.address],
      );
      const id = await station(w, 'aabbcc00000f');
      expect(((await requestAutoRegistration(deps(), w.address, id, IP)).body as any).error.code).toBe('DUPLICATE_DEVICE');
      await pool.query('DELETE FROM website_station_chain_registrations WHERE station_id = $1', [onChain]);
    }
  });

  it('one device claimed under two providers by two stations: only the first goes on', async () => {
    const w = wallet();
    const amb = await station(w, 'aabbcc000009');
    const eco = await station(w, 'aabbcc000009', { provider: 'ecowitt' });
    const ecoDeps = { ...deps(), verifiers: new Map([['ecowitt', async () => ({ kind: 'fresh' as const, ageMinutes: 1 })]]) };
    expect((await requestAutoRegistration(deps(), w.address, amb, IP)).status).toBe(202);
    const second = await requestAutoRegistration(ecoDeps, w.address, eco, IP);
    expect((second.body as any).error.code).toBe('DUPLICATE_DEVICE');
    // The second station's claim was given back.
    expect((await pool.query('SELECT 1 FROM website_station_device_claims WHERE station_id = $1', [eco])).rows).toEqual([]);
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
