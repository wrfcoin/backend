/**
 * Automatic website station registration: the brand ownership check, the
 * duplicate-device guard, the row handed to the registrar and its HMAC, and the
 * default-off switches. Made-up wallets, stations and devices; the database
 * and the registrar service are in-memory fakes keyed on the module's own SQL.
 */
import crypto from 'node:crypto';
import {
  ACCEPT_CLAIM_SQL,
  ACCEPT_STATION_CLAIMS_SQL,
  DROP_EXPIRED_CLAIM_SQL,
  INSERT_CLAIM_SQL,
  RELEASE_CLAIM_SQL,
  SELECT_CLAIM_SQL,
  SELECT_STATION_OTHER_CLAIM_SQL,
  SELECT_STATION_PENDING_CLAIM_SQL,
  TAKE_OVER_CLAIM_SQL,
  DEVICE_ON_CHAIN_ELSEWHERE_SQL,
  OWNED_WEBSITE_STATION_SQL,
  SELECT_AUTO_CANDIDATE_SQL,
  RECOVERY_LOCK_TIMEOUT_SQL,
  STATION_CLAIM_LOCK_SQL,
  STATION_CLAIM_TRY_LOCK_SQL,
  SELECT_STATION_CLAIM_SQL,
  releaseStaleStationClaim,
  stationClaimLockHolders,
  stationClaimLockMaxHolders,
  STATION_DEVICE_RECHECK_SQL,
  canonicalDeviceId,
  deviceHash,
  readAutoRegistrationStatus,
  registrarWebSignature,
  requestAutoRegistration,
  resolveAutoRegistrationConfig,
  websiteStationAutoRegistrationEnabled,
  type AutoRegistrationDeps,
  type RegistrarResponse,
} from '../server/services/website-station-auto-registration';
import type { ProviderCheck, ProviderChecker } from '../server/services/website-station-export';
import { buildStationOwnershipMessage } from '../shared/mobile-station-messages';
import { CLAIMED_DEVICE_ELSEWHERE_SQL, macHexSql } from '../server/utils/device-mac';

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
function wallet(seed: number) {
  const key = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, Buffer.alloc(32, seed)]), format: 'der', type: 'pkcs8',
  });
  const spki = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }) as Buffer;
  const publicKey = spki.subarray(spki.length - 32).toString('hex');
  const address = `0x${crypto.createHash('sha3-256').update(Buffer.from(publicKey, 'hex')).digest('hex').slice(0, 40)}`;
  return { publicKey, address, sign: (m: Buffer) => crypto.sign(null, m, key).toString('hex') };
}

const CHAIN = { chainId: '888', networkId: 'testnet' };
const STATION = 'pws-0123456789abcdef';
const OTHER_STATION = 'pws-fedcba9876543210';
const SECRET = 's'.repeat(40);
const SALT = 'salt-0123456789abcdef';
const IP = '203.0.113.7';

interface Candidate {
  station_id: string; owner_address: string; owner_pubkey: string; ownership_signature: string;
  station_owner_address: string; is_active: boolean; latitude: number; longitude: number; mac: string | null;
  provider: string; encrypted_api_key: string | null; key_iv: string | null; key_tag: string | null;
  encrypted_app_key: string | null; app_iv: string | null; app_tag: string | null;
}

function candidate(w: ReturnType<typeof wallet>, stationId = STATION, extra: Partial<Candidate> = {}): Candidate {
  return {
    station_id: stationId,
    owner_address: w.address,
    owner_pubkey: w.publicKey,
    ownership_signature: w.sign(buildStationOwnershipMessage({ ...CHAIN, stationId, ownerAddress: w.address })),
    station_owner_address: w.address,
    is_active: true,
    // Made up and off the grid on purpose: only the grid point may leave.
    latitude: 10 + 1 / 3,
    longitude: -(20 + 2 / 3),
    mac: 'AA:BB:CC:DD:EE:01',
    provider: 'ambient',
    encrypted_api_key: 'e', key_iv: 'i', key_tag: 't', encrypted_app_key: 'e2', app_iv: 'i2', app_tag: 't2',
    ...extra,
  };
}

function fakeDb(candidates: Candidate[], opts: { onChainElsewhere?: boolean; owned?: string[]; ownedBy?: string; lockBusy?: boolean } = {}) {
  // device hash -> claim. `stale` stands for "past its TTL" (the SQL owns the clock).
  interface Claim { station: string; status: 'pending' | 'accepted'; attempt: string; stale?: boolean }
  const claims = new Map<string, Claim>();
  const statements: string[] = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      statements.push(sql);
      if (sql === SELECT_AUTO_CANDIDATE_SQL) {
        const [id, owner] = params as [string, string];
        return { rows: candidates.filter((c) => c.station_id === id && c.owner_address === owner) };
      }
      if (sql === DEVICE_ON_CHAIN_ELSEWHERE_SQL) return { rows: opts.onChainElsewhere ? [{ '?column?': 1 }] : [] };
      if (sql === SELECT_CLAIM_SQL) {
        const c = claims.get((params as string[])[0]);
        return { rows: c ? [{
          station_id: c.station, status: c.status, attempt: c.attempt,
          pending_expired: c.status === 'pending' && c.stale === true,
          accepted_expired: c.status === 'accepted' && c.stale === true,
        }] : [] };
      }
      if (sql === SELECT_STATION_OTHER_CLAIM_SQL) {
        const [id, hash] = params as string[];
        const hit = [...claims.entries()].find(([h, c]) => c.station === id && h !== hash);
        return { rows: hit ? [{
          device_hash: hit[0], status: hit[1].status, attempt: hit[1].attempt,
          pending_expired: hit[1].status === 'pending' && hit[1].stale === true,
          accepted_expired: hit[1].status === 'accepted' && hit[1].stale === true,
        }] : [] };
      }
      if (sql === DROP_EXPIRED_CLAIM_SQL) {
        const [hash, attempt, status] = params as string[];
        const c = claims.get(hash);
        if (!c || c.attempt !== attempt || c.status !== status || c.stale !== true) return { rows: [] };
        claims.delete(hash);
        return { rows: [{ device_hash: hash }] };
      }
      if (sql === INSERT_CLAIM_SQL) {
        const [hash, id, , attempt] = params as string[];
        // Unique on the device and on the station.
        if (claims.has(hash) || [...claims.values()].some((c) => c.station === id)) return { rows: [] };
        claims.set(hash, { station: id, status: 'pending', attempt });
        return { rows: [{ attempt }] };
      }
      if (sql === TAKE_OVER_CLAIM_SQL) {
        const [hash, id, , attempt, seen, seenStatus] = params as string[];
        const c = claims.get(hash);
        // Fenced on attempt and status; the expiry is checked again in the statement.
        if (!c || c.attempt !== seen || c.status !== seenStatus || c.stale !== true) return { rows: [] };
        if ([...claims.entries()].some(([h, o]) => o.station === id && h !== hash)) {
          throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
        }
        claims.set(hash, { station: id, status: 'pending', attempt });
        return { rows: [{ attempt }] };
      }
      if (sql === ACCEPT_CLAIM_SQL) {
        const [hash, attempt] = params as string[];
        const c = claims.get(hash);
        if (!c || c.attempt !== attempt) return { rows: [] };
        c.status = 'accepted'; c.stale = false;
        return { rows: [{ attempt }] };
      }
      if (sql === RELEASE_CLAIM_SQL) {
        const [hash, attempt] = params as string[];
        const c = claims.get(hash);
        if (c && c.attempt === attempt && c.status === 'pending') claims.delete(hash);
        return { rows: [] };
      }
      if (sql === SELECT_STATION_PENDING_CLAIM_SQL) {
        const hit = [...claims.entries()].find(([, c]) => c.station === (params as string[])[0] && c.status === 'pending');
        return { rows: hit ? [{ device_hash: hit[0], attempt: hit[1].attempt }] : [] };
      }
      if (sql === ACCEPT_STATION_CLAIMS_SQL) {
        const [id, hash, attempt] = params as string[];
        const c = claims.get(hash);
        if (!c || c.station !== id || c.attempt !== attempt || c.status !== 'pending') return { rows: [] };
        c.status = 'accepted'; c.stale = false;
        return { rows: [{ device_hash: hash }] };
      }
      if (sql === CLAIMED_DEVICE_ELSEWHERE_SQL) {
        const [hashes, id] = params as [string[], string];
        const hit = [...claims.entries()].find(([h, c]) => hashes.includes(h) && c.station !== id);
        return { rows: hit ? [{ station_id: hit[1].station }] : [] };
      }
      if (sql === STATION_DEVICE_RECHECK_SQL) {
        const c = candidates.find((x) => x.station_id === (params as string[])[0]);
        return { rows: c ? [{ mac: c.mac }] : [] };
      }
      if (sql === SELECT_STATION_CLAIM_SQL) {
        const hit = [...claims.entries()].find(([, c]) => c.station === (params as string[])[0]);
        return { rows: hit ? [{
          device_hash: hit[0], status: hit[1].status, attempt: hit[1].attempt,
          pending_expired: hit[1].status === 'pending' && hit[1].stale === true,
          accepted_expired: hit[1].status === 'accepted' && hit[1].stale === true,
        }] : [] };
      }
      if (sql === OWNED_WEBSITE_STATION_SQL) {
        const [id, by] = params as [string, string];
        const mine = opts.ownedBy === undefined || opts.ownedBy === by;
        return { rows: mine && (opts.owned ?? []).includes(id) ? [{ station_id: id }] : [] };
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
    },
  };
  // The per-station claim lock runs on a dedicated connection; here it is recorded.
  // The per-station claim lock: a transaction of its own on a reserved connection.
  (pool as any).connect = async () => ({
    query: async (sql: string, params: unknown[] = []) => {
      if (sql === 'BEGIN' || sql === 'ROLLBACK' || sql === 'COMMIT' || sql === RECOVERY_LOCK_TIMEOUT_SQL) {
        statements.push(sql);
        return { rows: [] };
      }
      if (sql === STATION_CLAIM_TRY_LOCK_SQL) {
        statements.push(`TRY ${String(params[0])}`);
        return { rows: [{ locked: opts.lockBusy !== true }] };
      }
      if (sql === STATION_CLAIM_LOCK_SQL) {
        statements.push(`LOCK ${String(params[0])}`);
        if (opts.lockBusy) throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
        return { rows: [] };
      }
      throw new Error(`unexpected SQL on the lock connection: ${sql.slice(0, 40)}`);
    },
    release: () => { statements.push('RELEASE'); },
  });
  return { pool, claims, statements };
}

function registrar(answer: RegistrarResponse | ((req: any) => RegistrarResponse)) {
  const calls: any[] = [];
  const transport = async (req: any) => {
    calls.push(req);
    return typeof answer === 'function' ? answer(req) : answer;
  };
  return { transport, calls };
}

const HELD: RegistrarResponse = {
  status: 202,
  retryAfter: null,
  body: { ok: true, data: { stationId: STATION, status: 'held', releaseAt: '2026-12-11T00:00:00.000Z' } },
};

function deps(
  pool: AutoRegistrationDeps['pool'],
  transport: AutoRegistrationDeps['transport'],
  check: ProviderCheck | (() => Promise<ProviderCheck>) = { kind: 'fresh', ageMinutes: 5 },
): AutoRegistrationDeps & { checks: () => number } {
  let n = 0;
  const checker: ProviderChecker = async () => {
    n += 1;
    return typeof check === 'function' ? check() : check;
  };
  return {
    pool,
    transport,
    verifiers: new Map([['ambient', checker]]),
    config: { chain: CHAIN, registrarUrl: new URL('http://registrar.internal:8095'), sharedSecret: SECRET, deviceSalt: SALT },
    checks: () => n,
  };
}

describe('switches and configuration', () => {
  const on = {
    WEBSITE_STATION_AUTO_REGISTRATION_ENABLED: 'true',
    WEBSITE_STATION_CHAIN_REGISTRATION_ENABLED: 'true',
    STATION_REGISTRAR_URL: 'http://registrar.internal:8095',
    STATION_REGISTRAR_WEB_SHARED_SECRET: SECRET,
    WEBSITE_STATION_DEVICE_HASH_SALT: SALT,
  };

  it('is off by default and needs the chain registration switch too', () => {
    expect(websiteStationAutoRegistrationEnabled({})).toBe(false);
    expect(websiteStationAutoRegistrationEnabled({ WEBSITE_STATION_AUTO_REGISTRATION_ENABLED: 'true' })).toBe(false);
    expect(websiteStationAutoRegistrationEnabled(on)).toBe(true);
  });

  it('stays shut without a chain, a long secret, a salt or a plain URL', () => {
    expect(resolveAutoRegistrationConfig(CHAIN, on)).not.toBeNull();
    expect(resolveAutoRegistrationConfig(null, on)).toBeNull();
    expect(resolveAutoRegistrationConfig(CHAIN, { ...on, STATION_REGISTRAR_WEB_SHARED_SECRET: 'short' })).toBeNull();
    expect(resolveAutoRegistrationConfig(CHAIN, { ...on, WEBSITE_STATION_DEVICE_HASH_SALT: '' })).toBeNull();
    expect(resolveAutoRegistrationConfig(CHAIN, { ...on, STATION_REGISTRAR_URL: 'ftp://x' })).toBeNull();
    expect(resolveAutoRegistrationConfig(CHAIN, { ...on, STATION_REGISTRAR_URL: 'http://u:p@x' })).toBeNull();
    expect(resolveAutoRegistrationConfig(CHAIN, { ...on, WEBSITE_STATION_AUTO_REGISTRATION_ENABLED: 'false' })).toBeNull();
  });
});

describe('requestAutoRegistration', () => {
  it('refuses a device another station has claimed under another provider, and gives its own claim back', async () => {
    const w = wallet(1);
    const db = fakeDb([candidate(w)]);
    // The same device, claimed for another station through Ecowitt.
    db.claims.set(deviceHash(SALT, 'ecowitt', 'aabbccddee01'), { station: OTHER_STATION, status: 'accepted', attempt: 'b'.repeat(32) });
    const reg = registrar(HELD);
    const result = await requestAutoRegistration(deps(db.pool, reg.transport), w.address, STATION, IP);
    expect(result.status).toBe(409);
    expect((result.body as { error: { code: string } }).error.code).toBe('DUPLICATE_DEVICE');
    expect(reg.calls).toHaveLength(0);
    expect([...db.claims.values()].map((c) => c.station)).toEqual([OTHER_STATION]);
  });

  it('gives the claim back when the station changed its device while the brand was being asked', async () => {
    const w = wallet(1);
    const c = candidate(w);
    const db = fakeDb([c]);
    const reg = registrar(HELD);
    // A device change commits during the provider check (A -> B).
    const d = deps(db.pool, reg.transport, async () => { c.mac = 'AA:BB:CC:DD:EE:02'; return { kind: 'fresh', ageMinutes: 5 }; });
    const result = await requestAutoRegistration(d, w.address, STATION, IP);
    expect(result.status).toBe(409);
    expect((result.body as { error: { code: string } }).error.code).toBe('DEVICE_CHANGED');
    expect(db.claims.size).toBe(0);
    expect(reg.calls).toHaveLength(0);
    // The recheck runs after the device is reserved.
    const insert = db.statements.indexOf(INSERT_CLAIM_SQL);
    expect(insert).toBeGreaterThanOrEqual(0);
    expect(db.statements.indexOf(STATION_DEVICE_RECHECK_SQL)).toBeGreaterThan(insert);
    expect(STATION_DEVICE_RECHECK_SQL).toMatch(/FOR UPDATE OF w\s*$/);
  });

  it('checks the brand, claims the device and hands the registrar the grid row with an HMAC', async () => {
    const w = wallet(1);
    const db = fakeDb([candidate(w)]);
    const reg = registrar(HELD);
    const d = deps(db.pool, reg.transport);
    const result = await requestAutoRegistration(d, w.address.toUpperCase().replace('0X', '0x'), STATION, `::ffff:${IP}`);
    expect(result.status).toBe(202);
    expect(result.body).toEqual({
      success: true,
      autoRegistration: { stationId: STATION, status: 'held', releaseAt: '2026-12-11T00:00:00.000Z' },
    });
    expect(d.checks()).toBe(1);
    expect(reg.calls).toHaveLength(1);
    const call = reg.calls[0];
    expect(call.method).toBe('POST');
    expect(call.url.toString()).toBe('http://registrar.internal:8095/station-registrar/web-requests');
    expect(call.headers['x-forwarded-for']).toBe(IP);
    expect(call.headers['x-registrar-web-signature']).toBe(registrarWebSignature(SECRET, call.body));
    const sent = JSON.parse(call.body);
    expect(Object.keys(sent)).toEqual(['row', 'device_hash']);
    expect(sent.device_hash).toBe(deviceHash(SALT, 'ambient', 'aabbccddee01'));
    expect(sent.row).toEqual({
      station_id: STATION,
      owner_address: w.address,
      owner_pubkey: w.publicKey,
      owner_signature: candidate(w).ownership_signature,
      latitude: 10.3,
      longitude: -20.7,
      hardware_model: 'personal-weather-station',
      provenance_class: 'real',
      data_quality_tier: 'unverified',
    });
    // No device id, credential or fine coordinate leaves the backend.
    expect(call.body).not.toMatch(/aa:?bb|AABB|10\.333|20\.666|"e2"/i);
    expect(db.claims.get(sent.device_hash)).toMatchObject({ station: STATION, status: 'accepted' });
  });

  it('refuses when the brand does not list the device, it is not reporting, or the brand is down', async () => {
    const w = wallet(2);
    const cases: Array<[ProviderCheck, number, string]> = [
      [{ kind: 'no_device' }, 409, 'DEVICE_NOT_ON_ACCOUNT'],
      [{ kind: 'stale' }, 409, 'NOT_REPORTING'],
      [{ kind: 'unreachable' }, 503, 'PROVIDER_UNREACHABLE'],
    ];
    for (const [check, status, code] of cases) {
      const db = fakeDb([candidate(w)]);
      const reg = registrar(HELD);
      const result = await requestAutoRegistration(deps(db.pool, reg.transport, check), w.address, STATION, IP);
      expect([result.status, (result.body as any).error.code]).toEqual([status, code]);
      expect(reg.calls).toHaveLength(0);
      expect(db.claims.size).toBe(0);
    }
    // A checker that throws is a brand that could not be read.
    const db = fakeDb([candidate(w)]);
    const reg = registrar(HELD);
    const thrown = await requestAutoRegistration(
      deps(db.pool, reg.transport, () => Promise.reject(new Error('boom'))), w.address, STATION, IP);
    expect((thrown.body as any).error.code).toBe('PROVIDER_UNREACHABLE');
  });

  it('keeps an unsupported brand and incomplete credentials on the manual batch', async () => {
    const w = wallet(3);
    for (const [extra, code] of [
      [{ provider: 'ecowitt' }, 'PROVIDER_NOT_SUPPORTED'],
      [{ mac: null }, 'CREDENTIALS_INCOMPLETE'],
      // A stored value that is not a MAC is no device: never sent.
      [{ mac: 'aa:bb:cc:dd:ee:01g' }, 'CREDENTIALS_INCOMPLETE'],
      [{ encrypted_app_key: null }, 'CREDENTIALS_INCOMPLETE'],
    ] as Array<[Partial<Candidate>, string]>) {
      const db = fakeDb([candidate(w, STATION, extra)]);
      const reg = registrar(HELD);
      const result = await requestAutoRegistration(deps(db.pool, reg.transport), w.address, STATION, IP);
      expect((result.body as any).error.code).toBe(code);
      expect(reg.calls).toHaveLength(0);
    }
  });

  it('the same device can never be registered for a second station', async () => {
    const w = wallet(4);
    const other = wallet(5);
    const db = fakeDb([candidate(w), candidate(other, OTHER_STATION, { mac: 'aa-bb-cc-dd-ee-01' })]);
    const reg = registrar((req) => ({
      ...HELD,
      body: { ok: true, data: { ...(HELD.body as any).data, stationId: JSON.parse(req.body).row.station_id } },
    }));
    expect((await requestAutoRegistration(deps(db.pool, reg.transport), w.address, STATION, IP)).status).toBe(202);
    // The same MAC written another way, under another wallet and station.
    const second = await requestAutoRegistration(deps(db.pool, reg.transport), other.address, OTHER_STATION, IP);
    expect([second.status, (second.body as any).error.code]).toEqual([409, 'DUPLICATE_DEVICE']);
    expect(reg.calls).toHaveLength(1);
    // The first station may ask again (its own claim).
    expect((await requestAutoRegistration(deps(db.pool, reg.transport), w.address, STATION, IP)).status).toBe(202);
  });

  /** Answers POSTs with `post` and status GETs from `held` (station id -> registrar status, or 404). */
  function registrarWith(post: (req: any) => RegistrarResponse | Promise<RegistrarResponse>, held: Record<string, string> = {}) {
    const calls: any[] = [];
    const transport = async (req: any) => {
      calls.push(req);
      if (req.method === 'GET') {
        const id = String(req.url).split('/').pop() as string;
        if (!held[id]) return { status: 404, retryAfter: null, body: { error: { code: 'NOT_REQUESTED' } } };
        return { status: 200, retryAfter: null, body: { ok: true, data: { stationId: id, status: held[id] } } };
      }
      return post(req);
    };
    return { transport, calls };
  }
  const heldFor = (req: any): RegistrarResponse => ({
    ...HELD,
    body: { ok: true, data: { ...(HELD.body as any).data, stationId: JSON.parse(req.body).row.station_id } },
  });

  it('a definitive refusal releases the claim, so the device is free again', async () => {
    const w = wallet(13);
    const other = wallet(14);
    const answers: RegistrarResponse[] = [
      { status: 429, retryAfter: '60', body: { error: { code: 'DAILY_TOTAL' } } },
      { status: 503, retryAfter: null, body: { error: { code: 'REGISTRAR_WEB_NOT_ACTIVE' } } },
      { status: 422, retryAfter: null, body: { error: { code: 'REGISTRATION_REFUSED' } } },
      { status: 403, retryAfter: null, body: { error: { code: 'REQUEST_NOT_AUTHENTICATED' } } },
    ];
    for (const answer of answers) {
      const db = fakeDb([candidate(w), candidate(other, OTHER_STATION, { mac: 'aa-bb-cc-dd-ee-01' })]);
      const first = await requestAutoRegistration(deps(db.pool, async () => answer), w.address, STATION, IP);
      expect(first.status).not.toBe(202);
      expect(db.claims.size).toBe(0);
      const reg = registrarWith(heldFor);
      expect((await requestAutoRegistration(deps(db.pool, reg.transport), other.address, OTHER_STATION, IP)).status).toBe(202);
    }
  });

  it('an unknown outcome keeps the claim; a lost acceptance is found at the registrar, never taken over', async () => {
    const w = wallet(17);
    const other = wallet(18);
    const unknowns: Array<RegistrarResponse | 'throw'> = [
      'throw',
      { status: 500, retryAfter: null, body: null },
      { status: 502, retryAfter: null, body: { error: { code: 'SOMETHING_NEW' } } },
      { status: 202, retryAfter: null, body: { garbage: true } },
    ];
    for (const answer of unknowns) {
      const db = fakeDb([candidate(w), candidate(other, OTHER_STATION, { mac: 'aa-bb-cc-dd-ee-01' })]);
      // The registrar commits the request, then the answer is lost.
      const held: Record<string, string> = {};
      const lost = registrarWith(async (req) => {
        held[JSON.parse(req.body).row.station_id] = 'held';
        if (answer === 'throw') throw new Error('socket hang up');
        return answer;
      }, held);
      expect((await requestAutoRegistration(deps(db.pool, lost.transport), w.address, STATION, IP)).status).toBe(503);
      const [hash] = [...db.claims.keys()];
      expect(db.claims.get(hash)).toMatchObject({ station: STATION, status: 'pending' });
      // Fresh: another station is refused, and so is a second attempt by the owner.
      const reg = registrarWith(heldFor, held);
      expect(((await requestAutoRegistration(deps(db.pool, reg.transport), other.address, OTHER_STATION, IP)).body as any)
        .error.code).toBe('DUPLICATE_DEVICE');
      expect(((await requestAutoRegistration(deps(db.pool, reg.transport), w.address, STATION, IP)).body as any)
        .error.code).toBe('REQUEST_IN_PROGRESS');
      // Expired: the registrar is asked first, it holds the request, so the claim becomes durable.
      db.claims.get(hash)!.stale = true;
      expect(((await requestAutoRegistration(deps(db.pool, reg.transport), other.address, OTHER_STATION, IP)).body as any)
        .error.code).toBe('DUPLICATE_DEVICE');
      expect(db.claims.get(hash)).toMatchObject({ station: STATION, status: 'accepted' });
      expect(reg.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    }
  });

  it('an expired claim the registrar does not know is taken over; an unreachable registrar takes nothing', async () => {
    const w = wallet(19);
    const other = wallet(20);
    const db = fakeDb([candidate(w), candidate(other, OTHER_STATION, { mac: 'aa-bb-cc-dd-ee-01' })]);
    const crashed = registrarWith(async () => { throw new Error('timeout'); });
    await requestAutoRegistration(deps(db.pool, crashed.transport), w.address, STATION, IP);
    const [hash] = [...db.claims.keys()];
    db.claims.get(hash)!.stale = true;
    const down = async () => { throw new Error('down'); };
    expect(((await requestAutoRegistration(deps(db.pool, down), other.address, OTHER_STATION, IP)).body as any)
      .error.code).toBe('REGISTRAR_UNAVAILABLE');
    expect(db.claims.get(hash)).toMatchObject({ station: STATION });
    const reg = registrarWith(heldFor);
    expect((await requestAutoRegistration(deps(db.pool, reg.transport), other.address, OTHER_STATION, IP)).status).toBe(202);
    expect(db.claims.get(hash)).toMatchObject({ station: OTHER_STATION, status: 'accepted' });
  });

  it('a duplicate answer about an earlier record never makes this claim durable', async () => {
    for (const code of ['ALREADY_REQUESTED', 'STATION_ALREADY_REGISTERED']) {
      const w = wallet(15);
      const db = fakeDb([candidate(w)]);
      const already = registrar({ status: 409, retryAfter: null, body: { error: { code } } });
      const result = await requestAutoRegistration(deps(db.pool, already.transport), w.address, STATION, IP);
      expect(result.status).toBe(409);
      expect((result.body as any).error.code).toBe(code);
      expect(db.claims.size).toBe(0);
    }
  });

  it('an expired claim whose request was refused, then a different device: the old record never accepts the new one', async () => {
    const w = wallet(36);
    const station = candidate(w, STATION, { mac: 'AA:00:00:00:00:E1' });
    const db = fakeDb([station], { owned: [STATION] });
    const held: Record<string, string> = {};
    const lost = registrarWith(async (req) => {
      held[JSON.parse(req.body).row.station_id] = 'held';
      throw new Error('socket hang up');
    }, held);
    await requestAutoRegistration(deps(db.pool, lost.transport), w.address, STATION, IP);
    const [d1] = [...db.claims.keys()];
    // The old request is refused later; its claim expires.
    held[STATION] = 'refused';
    db.claims.get(d1)!.stale = true;
    station.mac = 'AA:00:00:00:00:E2';
    // The registrar dedupes on the station id: the retained refused record answers ALREADY_REQUESTED.
    const dedupe = registrarWith(() => ({ status: 409, retryAfter: null, body: { error: { code: 'ALREADY_REQUESTED' } } }), held);
    expect(((await requestAutoRegistration(deps(db.pool, dedupe.transport), w.address, STATION, IP)).body as any)
      .error.code).toBe('ALREADY_REQUESTED');
    expect(dedupe.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(db.claims.size).toBe(0);
  });

  it('concurrent attempts: one in flight per device, and a stale attempt cannot release or accept a new claim', async () => {
    const w = wallet(21);
    const other = wallet(22);
    const db = fakeDb([candidate(w), candidate(other, OTHER_STATION, { mac: 'aa-bb-cc-dd-ee-01' })]);
    let releaseFirst: (r: RegistrarResponse) => void = () => undefined;
    const slow = registrarWith((req) => new Promise<RegistrarResponse>((resolve) => { releaseFirst = () => resolve(heldFor(req)); }));
    const first = requestAutoRegistration(deps(db.pool, slow.transport), w.address, STATION, IP);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    // While the first is in flight: same station and another station are both refused.
    const fast = registrarWith(heldFor);
    const [same, rival] = await Promise.all([
      requestAutoRegistration(deps(db.pool, fast.transport), w.address, STATION, IP),
      requestAutoRegistration(deps(db.pool, fast.transport), other.address, OTHER_STATION, IP),
    ]);
    expect((same.body as any).error.code).toBe('REQUEST_IN_PROGRESS');
    expect((rival.body as any).error.code).toBe('DUPLICATE_DEVICE');
    expect(fast.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    releaseFirst(HELD);
    expect((await first).status).toBe(202);
    const [hash] = [...db.claims.keys()];
    expect(db.claims.get(hash)).toMatchObject({ station: STATION, status: 'accepted' });

    // Fencing: an old attempt's late refusal or acceptance does not touch a newer attempt's claim.
    const fenced = fakeDb([candidate(w), candidate(other, OTHER_STATION, { mac: 'aa-bb-cc-dd-ee-01' })]);
    let lateAnswer: (r: RegistrarResponse) => void = () => undefined;
    const late = registrarWith(() => new Promise<RegistrarResponse>((resolve) => { lateAnswer = resolve; }));
    const old = requestAutoRegistration(deps(fenced.pool, late.transport), w.address, STATION, IP);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const [h] = [...fenced.claims.keys()];
    fenced.claims.get(h)!.stale = true; // the old attempt outlived its TTL
    const newer = registrarWith((req) => new Promise<RegistrarResponse>(() => { void req; })); // never answers
    void requestAutoRegistration(deps(fenced.pool, newer.transport), other.address, OTHER_STATION, IP);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(fenced.claims.get(h)).toMatchObject({ station: OTHER_STATION, status: 'pending' });
    lateAnswer({ status: 429, retryAfter: null, body: { error: { code: 'DAILY_TOTAL' } } });
    await old;
    expect(fenced.claims.get(h)).toMatchObject({ station: OTHER_STATION, status: 'pending' });
  });

  it('a stale take-over cannot overwrite a claim its own attempt accepted while the registrar was asked', async () => {
    const w = wallet(31);
    const other = wallet(32);
    const db = fakeDb([candidate(w), candidate(other, OTHER_STATION, { mac: 'aa-bb-cc-dd-ee-01' })]);
    let answerFirst: (r: RegistrarResponse) => void = () => undefined;
    const slow = registrarWith((req) => new Promise<RegistrarResponse>((resolve) => { answerFirst = () => resolve(heldFor(req)); }));
    const first = requestAutoRegistration(deps(db.pool, slow.transport), w.address, STATION, IP);
    for (let i = 0; i < 3; i += 1) await new Promise((r) => setImmediate(r));
    const [hash] = [...db.claims.keys()];
    db.claims.get(hash)!.stale = true; // read as expired by the rival below
    // The rival reads the expired claim and asks the registrar, which lags and says it holds nothing.
    let answerGet: () => void = () => undefined;
    const rivalPosts: any[] = [];
    const lagging = async (req: any): Promise<RegistrarResponse> => {
      if (req.method === 'GET') {
        await new Promise<void>((resolve) => { answerGet = resolve; });
        return { status: 404, retryAfter: null, body: { error: { code: 'NOT_REQUESTED' } } };
      }
      rivalPosts.push(req);
      return heldFor(req);
    };
    const rival = requestAutoRegistration(deps(db.pool, lagging), other.address, OTHER_STATION, IP);
    for (let i = 0; i < 3; i += 1) await new Promise((r) => setImmediate(r));
    // Meanwhile the first attempt's acceptance arrives and makes its claim durable.
    answerFirst(HELD);
    expect((await first).status).toBe(202);
    expect(db.claims.get(hash)).toMatchObject({ station: STATION, status: 'accepted' });
    answerGet();
    expect(((await rival).body as any).error.code).toBe('REQUEST_IN_PROGRESS');
    expect(rivalPosts).toHaveLength(0);
    expect(db.claims.get(hash)).toMatchObject({ station: STATION, status: 'accepted' });
  });

  it('success is reported only when the acceptance actually lands on this attempt\'s claim', async () => {
    const w = wallet(34);
    const db = fakeDb([candidate(w)]);
    let answer: (r: RegistrarResponse) => void = () => undefined;
    const slow = registrarWith((req) => new Promise<RegistrarResponse>((resolve) => { answer = () => resolve(heldFor(req)); }));
    const pending = requestAutoRegistration(deps(db.pool, slow.transport), w.address, STATION, IP);
    for (let i = 0; i < 3; i += 1) await new Promise((r) => setImmediate(r));
    const [hash] = [...db.claims.keys()];
    db.claims.get(hash)!.attempt = 'f'.repeat(32); // the claim changed hands meanwhile
    answer(HELD);
    const result = await pending;
    expect(result.status).toBe(503);
    expect((result.body as any).error.code).toBe('REGISTRAR_UNAVAILABLE');
    expect(db.claims.get(hash)).toMatchObject({ status: 'pending', attempt: 'f'.repeat(32) });
  });

  it('a station whose device changed keeps its earlier claim until that request is resolved', async () => {
    const w = wallet(33);
    const station = candidate(w, STATION, { mac: 'AA:00:00:00:00:D1' });
    const db = fakeDb([station], { owned: [STATION] });
    // The first request reaches the registrar, the answer is lost.
    const held: Record<string, string> = {};
    const lost = registrarWith(async (req) => {
      held[JSON.parse(req.body).row.station_id] = 'held';
      throw new Error('socket hang up');
    }, held);
    expect((await requestAutoRegistration(deps(db.pool, lost.transport), w.address, STATION, IP)).status).toBe(503);
    const [d1] = [...db.claims.keys()];
    // The owner reconnects another device and retries: no claim on it, nothing sent.
    station.mac = 'AA:00:00:00:00:D2';
    const already = registrarWith(() => ({ status: 409, retryAfter: null, body: { error: { code: 'ALREADY_REQUESTED' } } }), held);
    expect(((await requestAutoRegistration(deps(db.pool, already.transport), w.address, STATION, IP)).body as any)
      .error.code).toBe('REQUEST_IN_PROGRESS');
    expect(already.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    expect([...db.claims.keys()]).toEqual([d1]);
    // The status read reconciles the one claim the request was sent under.
    expect((await readAutoRegistrationStatus(deps(db.pool, already.transport), w.address, STATION)).status).toBe(200);
    expect([...db.claims.keys()]).toEqual([d1]);
    expect(db.claims.get(d1)).toMatchObject({ status: 'accepted' });
    // Expired while the registrar still holds it: still the earlier device's.
    db.claims.get(d1)!.stale = true;
    expect(((await requestAutoRegistration(deps(db.pool, already.transport), w.address, STATION, IP)).body as any)
      .error.code).toBe('ALREADY_REQUESTED');
    expect([...db.claims.keys()]).toEqual([d1]);
    // Only once the registrar holds nothing live is the earlier claim dropped and the new device claimed.
    db.claims.get(d1)!.stale = true;
    held[STATION] = 'refused';
    const fresh = registrarWith(heldFor, held);
    expect((await requestAutoRegistration(deps(db.pool, fresh.transport), w.address, STATION, IP)).status).toBe(202);
    const [d2] = [...db.claims.keys()];
    expect(d2).not.toBe(d1);
    expect(db.claims.get(d2)).toMatchObject({ station: STATION, status: 'accepted' });
    expect(fresh.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('a delayed status answer cannot accept a claim reserved after it was asked', async () => {
    const w = wallet(35);
    const db = fakeDb([candidate(w)], { owned: [STATION] });
    const lost = registrarWith(async () => { throw new Error('lost'); });
    await requestAutoRegistration(deps(db.pool, lost.transport), w.address, STATION, IP);
    const [hash] = [...db.claims.keys()];
    const oldAttempt = db.claims.get(hash)!.attempt;
    // The status read asks the registrar; its answer ("held") is delayed.
    let answer: () => void = () => undefined;
    const delayed = async (): Promise<RegistrarResponse> => {
      await new Promise<void>((resolve) => { answer = resolve; });
      return { status: 200, retryAfter: null, body: { ok: true, data: { stationId: STATION, status: 'held' } } };
    };
    const read = readAutoRegistrationStatus(deps(db.pool, delayed), w.address, STATION);
    for (let i = 0; i < 3; i += 1) await new Promise((r) => setImmediate(r));
    // Meanwhile the old request went terminal, the claim expired and a replacement was reserved.
    db.claims.get(hash)!.stale = true;
    const replacement = registrarWith(async () => { throw new Error('lost again'); }, { [STATION]: 'refused' });
    expect((await requestAutoRegistration(deps(db.pool, replacement.transport), w.address, STATION, IP)).status).toBe(503);
    const fresh = db.claims.get(hash)!;
    expect(fresh.attempt).not.toBe(oldAttempt);
    expect(fresh.status).toBe('pending');
    answer();
    expect((await read).status).toBe(200);
    expect(db.claims.get(hash)).toMatchObject({ status: 'pending', attempt: fresh.attempt });
  });

  it('the status read makes a claim durable when the registrar holds the request', async () => {
    const w = wallet(23);
    const db = fakeDb([candidate(w)], { owned: [STATION] });
    const lost = registrarWith(async () => { throw new Error('lost'); });
    await requestAutoRegistration(deps(db.pool, lost.transport), w.address, STATION, IP);
    const reg = registrarWith(heldFor, { [STATION]: 'held' });
    expect((await readAutoRegistrationStatus(deps(db.pool, reg.transport), w.address, STATION)).status).toBe(200);
    expect([...db.claims.values()][0]).toMatchObject({ station: STATION, status: 'accepted' });
  });

  it('refuses a device already on chain under another station (the manual batch included)', async () => {
    const w = wallet(6);
    const db = fakeDb([candidate(w)], { onChainElsewhere: true });
    const reg = registrar(HELD);
    const result = await requestAutoRegistration(deps(db.pool, reg.transport), w.address, STATION, IP);
    expect((result.body as any).error.code).toBe('DUPLICATE_DEVICE');
    expect(db.claims.size).toBe(0);
    expect(reg.calls).toHaveLength(0);
  });

  it('refuses a caller who is not the owner, a named or phone id, and an unknown address', async () => {
    const w = wallet(7);
    const thief = wallet(8);
    const db = fakeDb([candidate(w)]);
    const reg = registrar(HELD);
    const d = deps(db.pool, reg.transport);
    expect((await requestAutoRegistration(d, thief.address, STATION, IP)).status).toBe(409);
    expect((await requestAutoRegistration(d, w.address, 'my-backyard', IP)).status).toBe(409);
    expect((await requestAutoRegistration(d, w.address, 'mob-0123456789abcdef0123456789abcdef', IP)).status).toBe(409);
    expect((await requestAutoRegistration(d, w.address, STATION, 'not-an-ip')).status).toBe(400);
    expect((await requestAutoRegistration(d, 'nobody', STATION, IP)).status).toBe(401);
    expect(reg.calls).toHaveLength(0);
    expect(d.checks()).toBe(0);
  });

  it('refuses a stored proof that is not the caller key or does not verify', async () => {
    const w = wallet(9);
    const other = wallet(10);
    // Proof by another key stored against this owner: refused before any brand read.
    const db = fakeDb([candidate(w, STATION, { owner_pubkey: other.publicKey })]);
    const reg = registrar(HELD);
    const d = deps(db.pool, reg.transport);
    expect((await requestAutoRegistration(d, w.address, STATION, IP)).status).toBe(409);
    expect(d.checks()).toBe(0);
    // A signature over another station id: the export builder refuses it, nothing is sent.
    const bad = fakeDb([candidate(w, STATION, { ownership_signature: candidate(w, OTHER_STATION).ownership_signature })]);
    const reg2 = registrar(HELD);
    expect((await requestAutoRegistration(deps(bad.pool, reg2.transport), w.address, STATION, IP)).status).toBe(409);
    expect(reg2.calls).toHaveLength(0);
    // Verified before anything is reserved: no device claim for a row that cannot be sent.
    expect(bad.claims.size).toBe(0);
  });

  it('relays only known registrar codes, with fixed wording', async () => {
    const w = wallet(11);
    const cases: Array<[RegistrarResponse, number, string]> = [
      [{ status: 429, retryAfter: '3600', body: { error: { code: 'DAILY_PER_OWNER', message: 'raw upstream' } } }, 429, 'DAILY_PER_OWNER'],
      [{ status: 503, retryAfter: null, body: { error: { code: 'REGISTRAR_WEB_NOT_ACTIVE' } } }, 503, 'REGISTRAR_WEB_NOT_ACTIVE'],
      [{ status: 409, retryAfter: null, body: { error: { code: 'SOMETHING_NEW' } } }, 409, 'REGISTRAR_UNAVAILABLE'],
      [{ status: 500, retryAfter: null, body: null }, 503, 'REGISTRAR_UNAVAILABLE'],
      [{ status: 202, retryAfter: null, body: { data: { stationId: OTHER_STATION, status: 'held' } } }, 503, 'REGISTRAR_UNAVAILABLE'],
    ];
    for (const [answer, status, code] of cases) {
      const db = fakeDb([candidate(w)]);
      const result = await requestAutoRegistration(deps(db.pool, registrar(answer).transport), w.address, STATION, IP);
      expect([result.status, (result.body as any).error.code]).toEqual([status, code]);
      expect(JSON.stringify(result.body)).not.toContain('raw upstream');
    }
    const db = fakeDb([candidate(w)]);
    const limited = await requestAutoRegistration(deps(db.pool, registrar(cases[0][0]).transport), w.address, STATION, IP);
    expect((limited.body as any).error.retryAfterSeconds).toBe(3600);
  });
});

describe('releaseStaleStationClaim', () => {
  const statusAnswer = (status: number, state?: string): RegistrarResponse => ({
    status, retryAfter: null,
    body: state ? { ok: true, data: { stationId: STATION, status: state } } : { ok: false, error: { code: status === 404 ? 'NOT_REQUESTED' : 'X' } },
  });
  const setup = (claim?: { status: 'pending' | 'accepted'; stale?: boolean }, answer: RegistrarResponse = statusAnswer(404)) => {
    const w = wallet(1);
    const db = fakeDb([candidate(w)], { owned: [STATION], ownedBy: w.address.toLowerCase() });
    if (claim) db.claims.set('a'.repeat(64), { station: STATION, attempt: 'c'.repeat(32), ...claim });
    const reg = registrar(answer);
    return { w, db, reg, d: deps(db.pool, reg.transport) };
  };

  it('releases an expired claim when the registrar holds nothing for the station', async () => {
    for (const status of ['pending', 'accepted'] as const) {
      for (const answer of [statusAnswer(404), statusAnswer(200, 'refused')]) {
        const t = setup({ status, stale: true }, answer);
        expect(await releaseStaleStationClaim(t.d, t.w.address, STATION)).toBe('released');
        expect(t.db.claims.size).toBe(0);
        expect(t.reg.calls).toHaveLength(1);
      }
    }
  });

  it('keeps a claim that has not expired, one the registrar still holds, or when the registrar cannot be asked', async () => {
    const fresh = setup({ status: 'accepted' });
    expect(await releaseStaleStationClaim(fresh.d, fresh.w.address, STATION)).toBe('current');
    expect(fresh.reg.calls).toHaveLength(0);
    const held = setup({ status: 'accepted', stale: true }, statusAnswer(200, 'held'));
    expect(await releaseStaleStationClaim(held.d, held.w.address, STATION)).toBe('held');
    expect([...held.db.claims.values()][0]).toMatchObject({ status: 'accepted', stale: false });
    const down = setup({ status: 'pending', stale: true }, statusAnswer(503));
    expect(await releaseStaleStationClaim(down.d, down.w.address, STATION)).toBe('unavailable');
    expect(down.db.claims.size).toBe(1);
    expect(await releaseStaleStationClaim(setup().d, wallet(1).address, STATION)).toBe('none');
  });

  it('a 404 that is not the registrar\'s own "no request" answer is unknown: the claim is kept', async () => {
    for (const body of [null, {}, { ok: false, error: { code: 'NOT_FOUND' } }, '<html>404</html>']) {
      const t = setup({ status: 'accepted', stale: true }, { status: 404, retryAfter: null, body } as RegistrarResponse);
      expect(await releaseStaleStationClaim(t.d, t.w.address, STATION)).toBe('unavailable');
      expect(t.db.claims.size).toBe(1);
    }
  });

  it('a retry on an expired accepted claim is not refreshed before the registrar answers: a refusal frees it', async () => {
    const t = setup();
    const hash = deviceHash(SALT, 'ambient', 'aabbccddee01');
    t.db.claims.set(hash, { station: STATION, status: 'accepted', attempt: 'c'.repeat(32), stale: true });
    const transport = async (r: any) => (r.method === 'GET'
      ? { status: 404, retryAfter: null, body: { ok: false, error: { code: 'NOT_REQUESTED' } } }
      : { status: 422, retryAfter: null, body: { ok: false, error: { code: 'REGISTRATION_REFUSED' } } }) as RegistrarResponse;
    const result = await requestAutoRegistration(deps(t.db.pool, transport), t.w.address, STATION, IP);
    expect(result.status).toBe(422);
    // Not kept for another week: the claim is gone and the owner can change the device.
    expect(t.db.claims.has(hash)).toBe(false);
  });

  it('a retry on an expired accepted claim the registrar still holds refreshes it', async () => {
    const t = setup();
    const hash = deviceHash(SALT, 'ambient', 'aabbccddee01');
    t.db.claims.set(hash, { station: STATION, status: 'accepted', attempt: 'c'.repeat(32), stale: true });
    const reg = registrar((r: any) => (r.method === 'GET'
      ? { status: 200, retryAfter: null, body: { ok: true, data: { stationId: STATION, status: 'held' } } }
      : { status: 409, retryAfter: null, body: { ok: false, error: { code: 'ALREADY_REQUESTED' } } }) as RegistrarResponse);
    await requestAutoRegistration(deps(t.db.pool, reg.transport), t.w.address, STATION, IP);
    // Asked first; refreshed (still the same accepted claim) only because the registrar holds it.
    expect(reg.calls[0].method).toBe('GET');
    expect(t.db.claims.get(hash)).toMatchObject({ status: 'accepted', stale: false, attempt: 'c'.repeat(32) });
  });

  it('recovery and automatic registration check ownership first, then hold the station\'s claim lock around all their claim work', async () => {
    const key = `website-station-claim:${STATION}`;
    const t = setup({ status: 'accepted', stale: true });
    expect(await releaseStaleStationClaim(t.d, t.w.address, STATION)).toBe('released');
    const r = t.db.statements;
    expect(r.indexOf(OWNED_WEBSITE_STATION_SQL)).toBeLessThan(r.indexOf('BEGIN'));
    expect(r.slice(r.indexOf('BEGIN'), r.indexOf('BEGIN') + 3)).toEqual(['BEGIN', RECOVERY_LOCK_TIMEOUT_SQL, `LOCK ${key}`]);
    expect(r.indexOf(SELECT_STATION_CLAIM_SQL)).toBeGreaterThan(r.indexOf(`LOCK ${key}`));
    expect(r.indexOf(DROP_EXPIRED_CLAIM_SQL)).toBeLessThan(r.indexOf('ROLLBACK'));
    expect(r.slice(-2)).toEqual(['ROLLBACK', 'RELEASE']);
    const u = setup();
    await requestAutoRegistration(deps(u.db.pool, registrar(HELD).transport), u.w.address, STATION, IP);
    const q = u.db.statements;
    expect(q.indexOf(SELECT_AUTO_CANDIDATE_SQL)).toBeLessThan(q.indexOf('BEGIN'));
    expect(q[q.indexOf('BEGIN') + 1]).toBe(`TRY ${key}`);
    expect(q.indexOf(INSERT_CLAIM_SQL)).toBeGreaterThan(q.indexOf(`TRY ${key}`));
    expect(q.lastIndexOf(ACCEPT_CLAIM_SQL)).toBeLessThan(q.indexOf('ROLLBACK'));
    expect(q.slice(-2)).toEqual(['ROLLBACK', 'RELEASE']);
  });

  it('while a registration of the station is under way: recovery answers busy and deletes nothing; a second request is in progress', async () => {
    const w = wallet(1);
    const db = fakeDb([candidate(w)], { owned: [STATION], ownedBy: w.address.toLowerCase(), lockBusy: true });
    db.claims.set('a'.repeat(64), { station: STATION, status: 'accepted', attempt: 'c'.repeat(32), stale: true });
    const reg = registrar({ status: 404, retryAfter: null, body: { ok: false, error: { code: 'NOT_REQUESTED' } } });
    expect(await releaseStaleStationClaim(deps(db.pool, reg.transport), w.address, STATION)).toBe('busy');
    expect(db.claims.size).toBe(1);
    expect(db.statements).not.toContain(DROP_EXPIRED_CLAIM_SQL);
    const second = await requestAutoRegistration(deps(db.pool, reg.transport), w.address, STATION, IP);
    expect((second.body as { error: { code: string } }).error.code).toBe('REQUEST_IN_PROGRESS');
    expect(reg.calls).toHaveLength(0);
  });

  it('a non-owner never reaches the lock, so learns nothing about another wallet\'s busy station', async () => {
    const w = wallet(1);
    const db = fakeDb([candidate(w)], { owned: [STATION], ownedBy: w.address.toLowerCase(), lockBusy: true });
    const stranger = wallet(2);
    const reg = registrar(HELD);
    const auto = await requestAutoRegistration(deps(db.pool, reg.transport), stranger.address, STATION, IP);
    expect((auto.body as { error: { code: string } }).error.code).toBe('NOT_READY');
    expect(await releaseStaleStationClaim(deps(db.pool, reg.transport), stranger.address, STATION)).toBe('not_owner');
    expect(db.statements).not.toContain('BEGIN');
  });

  it('when the lock-holder cap is full, both answer busy at once without reserving a connection', async () => {
    const saved = process.env.STATION_CLAIM_LOCK_MAX_HOLDERS;
    // Room for exactly one more holder (an earlier test leaves one request that never answers).
    process.env.STATION_CLAIM_LOCK_MAX_HOLDERS = String(stationClaimLockHolders() + 1);
    try {
      const w = wallet(1);
      const other = wallet(2);
      const db = fakeDb([candidate(w), candidate(other, OTHER_STATION, { mac: 'AA:BB:CC:DD:EE:02' })], { owned: [STATION, OTHER_STATION] });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let sent!: () => void;
      const sending = new Promise<void>((resolve) => { sent = resolve; });
      const first = requestAutoRegistration(deps(db.pool, async (r: any) => { if (r.method === 'POST') { sent(); await gate; } return HELD; }),
        w.address, STATION, IP);
      await sending;
      const connects = db.statements.filter((x) => x === 'BEGIN').length;
      const second = await requestAutoRegistration(deps(db.pool, registrar(HELD).transport), other.address, OTHER_STATION, IP);
      expect((second.body as { error: { code: string } }).error.code).toBe('REQUEST_IN_PROGRESS');
      expect(await releaseStaleStationClaim(deps(db.pool, registrar(HELD).transport), other.address, OTHER_STATION)).toBe('busy');
      expect(db.statements.filter((x) => x === 'BEGIN').length).toBe(connects);
      release();
      expect((await first).status).toBe(202);
      // Freed: the other station goes through now.
      const heldOther = { ...HELD, body: { ok: true, data: { stationId: OTHER_STATION, status: 'held', releaseAt: '2026-12-11T00:00:00.000Z' } } };
      const after = await requestAutoRegistration(deps(db.pool, registrar(heldOther).transport), other.address, OTHER_STATION, IP);
      expect([after.status, (after.body as any).error?.code]).toEqual([202, undefined]);
    } finally {
      if (saved === undefined) delete process.env.STATION_CLAIM_LOCK_MAX_HOLDERS; else process.env.STATION_CLAIM_LOCK_MAX_HOLDERS = saved;
    }
  });

  it('the holder cap defaults to a quarter of the pool, at least one, and can be set', () => {
    expect(stationClaimLockMaxHolders({})).toBe(5);
    expect(stationClaimLockMaxHolders({ DB_POOL_SIZE: '8' })).toBe(2);
    expect(stationClaimLockMaxHolders({ DB_POOL_SIZE: '2' })).toBe(1);
    expect(stationClaimLockMaxHolders({ STATION_CLAIM_LOCK_MAX_HOLDERS: '3' })).toBe(3);
    expect(stationClaimLockMaxHolders({ STATION_CLAIM_LOCK_MAX_HOLDERS: '0', DB_POOL_SIZE: '40' })).toBe(10);
  });

  it('the holder cap is always below the pool: a larger setting is ignored, and a pool of 1 allows none', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(stationClaimLockMaxHolders({ DB_POOL_SIZE: '4', STATION_CLAIM_LOCK_MAX_HOLDERS: '4' })).toBe(1);
      expect(stationClaimLockMaxHolders({ DB_POOL_SIZE: '4', STATION_CLAIM_LOCK_MAX_HOLDERS: '50' })).toBe(1);
      expect(stationClaimLockMaxHolders({ DB_POOL_SIZE: '4', STATION_CLAIM_LOCK_MAX_HOLDERS: '3' })).toBe(3);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(stationClaimLockMaxHolders({ DB_POOL_SIZE: '1' })).toBe(0);
      expect(stationClaimLockMaxHolders({ DB_POOL_SIZE: '1', STATION_CLAIM_LOCK_MAX_HOLDERS: '1' })).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('with a pool of 1, both answer busy and never reserve a connection', async () => {
    const saved = { pool: process.env.DB_POOL_SIZE, cap: process.env.STATION_CLAIM_LOCK_MAX_HOLDERS };
    process.env.DB_POOL_SIZE = '1';
    delete process.env.STATION_CLAIM_LOCK_MAX_HOLDERS;
    try {
      const w = wallet(1);
      const db = fakeDb([candidate(w)], { owned: [STATION], ownedBy: w.address.toLowerCase() });
      db.claims.set('a'.repeat(64), { station: STATION, status: 'accepted', attempt: 'c'.repeat(32), stale: true });
      let reserved = 0;
      const connect = (db.pool as any).connect;
      (db.pool as any).connect = async () => { reserved += 1; return connect(); };
      const reg = registrar(HELD);
      // A fresh copy of the module: no holders counted from other tests.
      let fresh!: typeof import('../server/services/website-station-auto-registration');
      jest.isolateModules(() => { fresh = require('../server/services/website-station-auto-registration'); });
      expect(fresh.stationClaimLockHolders()).toBe(0);
      const auto = await fresh.requestAutoRegistration(deps(db.pool, reg.transport), w.address, STATION, IP);
      expect((auto.body as { error: { code: string } }).error.code).toBe('REQUEST_IN_PROGRESS');
      expect(await fresh.releaseStaleStationClaim(deps(db.pool, reg.transport), w.address, STATION)).toBe('busy');
      expect(reserved).toBe(0);
      expect(reg.calls).toHaveLength(0);
      expect(db.claims.size).toBe(1);
    } finally {
      for (const [k, v] of [['DB_POOL_SIZE', saved.pool], ['STATION_CLAIM_LOCK_MAX_HOLDERS', saved.cap]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });

  it('without a dedicated connection for the lock, neither runs (fail closed)', async () => {
    const t = setup({ status: 'accepted', stale: true });
    delete (t.db.pool as any).connect;
    await expect(releaseStaleStationClaim(t.d, t.w.address, STATION)).rejects.toThrow(/connect/);
    await expect(requestAutoRegistration(t.d, t.w.address, STATION, IP)).rejects.toThrow(/connect/);
    expect(t.db.claims.size).toBe(1);
    expect(t.reg.calls).toHaveLength(0);
  });

  it('only for the station\'s owner', async () => {
    const t = setup({ status: 'pending', stale: true });
    expect(await releaseStaleStationClaim(t.d, wallet(2).address, STATION)).toBe('not_owner');
    expect(await releaseStaleStationClaim(t.d, t.w.address, 'mob-' + '0'.repeat(32))).toBe('not_owner');
    expect(t.db.claims.size).toBe(1);
    expect(t.reg.calls).toHaveLength(0);
  });
});

describe('readAutoRegistrationStatus', () => {
  it('answers the owner only, from the registrar', async () => {
    const w = wallet(12);
    const db = fakeDb([], { owned: [STATION] });
    const reg = registrar({ status: 200, retryAfter: null, body: { ok: true, data: { stationId: STATION, status: 'registered', transactionId: 'a'.repeat(64) } } });
    const ok = await readAutoRegistrationStatus(deps(db.pool, reg.transport), w.address, STATION);
    expect(ok).toEqual({ status: 200, body: { success: true, autoRegistration: { stationId: STATION, status: 'registered', transactionId: 'a'.repeat(64) } } });
    expect(reg.calls[0].url.toString()).toBe(`http://registrar.internal:8095/station-registrar/requests/${STATION}`);
    const notMine = await readAutoRegistrationStatus(deps(fakeDb([]).pool, reg.transport), w.address, STATION);
    expect(notMine.status).toBe(404);
    expect(reg.calls).toHaveLength(1);
  });
});

describe('helpers', () => {
  it('the on-chain device check compares the validated MAC key, as the registration does', () => {
    expect(DEVICE_ON_CHAIN_ELSEWHERE_SQL).toContain(`${macHexSql("w.metadata->>'mac'")} = $2`);
    // Any provider: one physical device is one station.
    expect(DEVICE_ON_CHAIN_ELSEWHERE_SQL).not.toContain("metadata->>'provider'");
    expect(DEVICE_ON_CHAIN_ELSEWHERE_SQL).not.toContain('0-9a-z');
  });

  it('canonical device ids and hashes', () => {
    expect(canonicalDeviceId('AA:BB-cc-dd:ee01')).toBe('aabbccddee01');
    // Stored before MACs were checked: '.' and spaces read as separators, as the roster reads them.
    expect(canonicalDeviceId('AA:BB-cc.dd ee01')).toBe('aabbccddee01');
    expect(canonicalDeviceId(' aabbccddee01 ')).toBe('aabbccddee01');
    expect(canonicalDeviceId(null)).toBe('');
    // Only 12 hex digits once ':' and '-' are removed is a device id.
    for (const notMac of ['aa:bb:cc:dd:ee:ffg', 'aa:bb:cc:dd:ee:fg', 'aa:bb:cc:dd:ee', 'aabbccddeeff00', 'zz:bb:cc:dd:ee:ff']) {
      expect(canonicalDeviceId(notMac)).toBe('');
    }
    // One device, one hash: a suffix never makes a second device of it.
    const one = deviceHash(SALT, 'ambient', canonicalDeviceId('aa:bb:cc:dd:ee:ff'));
    expect(deviceHash(SALT, 'ambient', canonicalDeviceId('AA-BB-CC-DD-EE-FF'))).toBe(one);
    expect(canonicalDeviceId('aa:bb:cc:dd:ee:ffg')).not.toBe(canonicalDeviceId('aa:bb:cc:dd:ee:ff'));
    expect(deviceHash(SALT, 'ambient', 'aabbccddee01')).toMatch(/^[0-9a-f]{64}$/);
    expect(deviceHash(SALT, 'ambient', 'aabbccddee01')).not.toBe(deviceHash(SALT, 'ecowitt', 'aabbccddee01'));
    expect(deviceHash(SALT, 'ambient', 'aabbccddee01')).not.toBe(deviceHash('other-salt-0123456', 'ambient', 'aabbccddee01'));
  });
});
