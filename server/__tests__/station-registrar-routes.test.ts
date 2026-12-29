import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { jest, beforeEach, afterEach, describe, it, expect } from '@jest/globals';

// The station registrar proxy, with the registrar service as a fetch stand-in.
// Every key, id, signature and address below is synthetic.
const originalEnv = { ...process.env };
const originalFetch = global.fetch;
const STATION = `mob-${'3c'.repeat(16)}`;
const row = () => ({
  station_id: STATION,
  owner_address: `0x${'ab'.repeat(20)}`,
  owner_pubkey: 'cd'.repeat(32),
  owner_signature: 'ef'.repeat(64),
  latitude: 49.3,
  longitude: -123.1,
  hardware_model: 'phone-barometer',
  provenance_class: 'real',
  data_quality_tier: 'unverified',
});
const held = { ok: true, data: { stationId: STATION, status: 'held', releaseAt: '2026-11-22T20:00:00.000Z' } };
const OWNER = row().owner_address;
// The app registration the row is built from: same station, same 0.1 degree cell.
const APP_REGISTRATION = { stationId: STATION, cellLatE1: 493, cellLonE1: -1231 };

let upstream: jest.Mock<any>;
let lookups: string[];
type Deps = { walletOf?: (req: express.Request) => string | null; findAppRegistration?: (owner: string) => Promise<unknown> };
function makeApp({ parsed = false, ip = '81.2.69.1', deps }: { parsed?: boolean; ip?: string | null; deps?: Deps } = {}) {
  const app = express();
  // Stand-in for the entrypoint's trust-proxy resolution of req.ip.
  app.use((req, _res, next) => { Object.defineProperty(req, 'ip', { value: ip ?? undefined }); next(); });
  if (parsed) app.use(express.json({ limit: '1mb' }));
  // By default: signed in as the row's owner, with the matching app registration.
  const { createStationRegistrarRouter } = require('../routes/station-registrar-routes');
  app.use('/api/station-registrar', createStationRegistrarRouter({
    walletOf: () => OWNER,
    findAppRegistration: async (owner: string) => { lookups.push(owner); return APP_REGISTRATION; },
    ...deps,
  }));
  return app;
}
const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

beforeEach(() => {
  jest.resetModules();
  process.env = {
    ...originalEnv,
    STATION_REGISTRAR_PROXY_ENABLED: 'true',
    STATION_REGISTRAR_URL: 'http://station-registrar.invalid:8095',
    DISABLE_FILE_LOG_TRANSPORTS: 'true',
  };
  upstream = jest.fn(async () => reply(202, held));
  global.fetch = upstream as unknown as typeof fetch;
  lookups = [];
});
afterEach(() => {
  process.env = { ...originalEnv };
  global.fetch = originalFetch;
});

describe('station registrar proxy', () => {
  it('is off (404) unless the flag is set, and then calls nothing', async () => {
    for (const value of [undefined, 'false', '1', 'TRUE']) {
      if (value === undefined) delete process.env.STATION_REGISTRAR_PROXY_ENABLED;
      else process.env.STATION_REGISTRAR_PROXY_ENABLED = value;
      const app = express();
      app.use('/api/station-registrar', require('../routes/station-registrar-routes').default);
      const post = await request(app).post('/api/station-registrar/requests').send(row());
      expect(post.status).toBe(404);
      expect(post.body.error.code).toBe('REGISTRAR_DISABLED');
      expect((await request(app).get(`/api/station-registrar/requests/${STATION}`)).status).toBe(404);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('is 503 when on but no service URL is configured', async () => {
    delete process.env.STATION_REGISTRAR_URL;
    const res = await request(makeApp()).post('/api/station-registrar/requests').send(row());
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('REGISTRAR_UNAVAILABLE');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('forwards exactly the nine row fields and one client address, with no credential', async () => {
    const res = await request(makeApp()).post('/api/station-registrar/requests')
      .set('X-Forwarded-For', '203.0.113.50, 198.51.100.1')
      .send({ ...row(), extra: 'dropped', elevation: 12, submitted_at: 1 });
    expect(res.status).toBe(202);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toMatchObject({ stationId: STATION, status: 'held', releaseAt: held.data.releaseAt });
    const [url, init] = upstream.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe('http://station-registrar.invalid:8095/station-registrar/requests');
    expect(JSON.parse(init.body as string)).toEqual(row());
    const headers = init.headers as Record<string, string>;
    expect(headers['x-forwarded-for']).toBe('81.2.69.1');
    expect(JSON.stringify(headers).toLowerCase()).not.toContain('authorization');
    expect(init.redirect).toBe('manual');
  });

  it('strips the IPv4-mapped prefix and refuses when the address is unknown', async () => {
    await request(makeApp({ ip: '::ffff:81.2.69.1' })).post('/api/station-registrar/requests').send(row());
    expect(((upstream.mock.calls[0] as [URL, RequestInit])[1].headers as Record<string, string>)['x-forwarded-for']).toBe('81.2.69.1');
    upstream.mockClear();
    for (const ip of [null, '', 'not-an-ip']) {
      const res = await request(makeApp({ ip })).post('/api/station-registrar/requests').send(row());
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('CLIENT_ADDRESS_UNKNOWN');
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('refuses a malformed row before calling the service', async () => {
    const app = makeApp();
    const { latitude: _l, ...noLatitude } = row();
    for (const body of [{}, [], noLatitude, { ...row(), latitude: '49.3' }, { ...row(), station_id: 7 }, { ...row(), hardware_model: null }]) {
      const res = await request(app).post('/api/station-registrar/requests').send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('caps the body at 8 KiB, also behind a larger global parser', async () => {
    const big = { ...row(), pad: 'x'.repeat(9 * 1024) };
    for (const parsed of [false, true]) {
      const res = await request(makeApp({ parsed })).post('/api/station-registrar/requests').send(big);
      expect(res.status).toBe(413);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('keeps known refusal codes and status, Retry-After, and never upstream text', async () => {
    upstream.mockImplementation(async () => reply(429, {
      ok: false, error: { code: 'DAILY_PER_IP', message: 'leak: http://10.0.0.5 stack', retryAfterSeconds: 99 },
    }, { 'retry-after': '99' }));
    const res = await request(makeApp()).post('/api/station-registrar/requests').send(row());
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('99');
    expect(res.body.error.code).toBe('DAILY_PER_IP');
    expect(JSON.stringify(res.body)).not.toContain('10.0.0.5');

    upstream.mockImplementation(async () => reply(503, { ok: false, error: { code: 'REGISTRAR_NOT_ACTIVE', message: 'x' } }));
    const inactive = await request(makeApp()).post('/api/station-registrar/requests').send(row());
    expect(inactive.status).toBe(503);
    expect(inactive.body.error.code).toBe('REGISTRAR_NOT_ACTIVE');

    upstream.mockImplementation(async () => reply(422, { ok: false, error: { code: 'SOMETHING_NEW', message: 'x' } }));
    const unknown = await request(makeApp()).post('/api/station-registrar/requests').send(row());
    expect(unknown.status).toBe(422);
    expect(unknown.body.error.code).toBe('REGISTRAR_UNAVAILABLE');

    upstream.mockImplementation(async () => reply(500, { ok: false, error: { code: 'REGISTRAR_FAILED' } }));
    expect((await request(makeApp()).post('/api/station-registrar/requests').send(row())).status).toBe(503);
  });

  it('turns an unexpected acceptance, an oversized answer or a network failure into 503', async () => {
    for (const impl of [
      async () => reply(202, { ok: true, data: { ...held.data, status: 'registered' } }),
      async () => reply(202, { ok: true, data: { ...held.data, stationId: `mob-${'00'.repeat(16)}` } }),
      async () => reply(202, { ok: true, data: { ...held.data, releaseAt: 'soon' } }),
      async () => reply(202, { ok: true, data: { pad: 'x'.repeat(20 * 1024) } }),
      async () => { throw new Error('ECONNREFUSED 10.0.0.5'); },
    ]) {
      upstream.mockImplementation(impl);
      const res = await request(makeApp()).post('/api/station-registrar/requests').send(row());
      expect(res.status).toBe(503);
      expect(JSON.stringify(res.body)).not.toContain('10.0.0.5');
    }
  });

  it('serves a status with only the known fields, and no query string', async () => {
    const tx = '9a'.repeat(32);
    upstream.mockImplementation(async () => reply(200, {
      ok: true, data: { stationId: STATION, status: 'registered', transactionId: tx, owner_address: '0xleak', ip: '81.2.69.1' },
    }));
    const app = makeApp();
    const res = await request(app).get(`/api/station-registrar/requests/${STATION}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ stationId: STATION, status: 'registered', transactionId: tx });
    expect(String(upstream.mock.calls[0][0])).toBe(`http://station-registrar.invalid:8095/station-registrar/requests/${STATION}`);
    expect((await request(app).get(`/api/station-registrar/requests/${STATION}?x=1`)).status).toBe(400);

    upstream.mockImplementation(async () => reply(404, { ok: false, error: { code: 'NOT_REQUESTED' } }));
    const missing = await request(app).get(`/api/station-registrar/requests/${STATION}`);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_REQUESTED');

    for (const data of [
      { stationId: STATION, status: 'weird' },
      { stationId: STATION, status: 'registered', transactionId: 'nothex' },
      { stationId: STATION, status: 'refused', code: 'leak 10.0.0.5' },
      { stationId: `mob-${'00'.repeat(16)}`, status: 'held' },
    ]) {
      upstream.mockImplementation(async () => reply(200, { ok: true, data }));
      expect((await request(app).get(`/api/station-registrar/requests/${STATION}`)).status).toBe(503);
    }
  });

  it('refuses a station id that is not a phone id before calling the service', async () => {
    const app = makeApp();
    for (const id of ['ws-1', `mob-${'3C'.repeat(16)}`, `mob-${'3c'.repeat(15)}`, '..%2Fhealth']) {
      const res = await request(app).get(`/api/station-registrar/requests/${id}`);
      expect(res.status).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
  });
  it('forwards nothing without a wallet session, or for another wallet', async () => {
    const noSession = await request(makeApp({ deps: { walletOf: () => null } }))
      .post('/api/station-registrar/requests').send(row());
    expect(noSession.status).toBe(401);
    expect(noSession.body.error.code).toBe('WALLET_SESSION_REQUIRED');
    const other = await request(makeApp({ deps: { walletOf: () => `0x${'12'.repeat(20)}` } }))
      .post('/api/station-registrar/requests').send(row());
    expect(other.status).toBe(403);
    expect(other.body.error.code).toBe('NOT_YOUR_STATION');
    expect(lookups).toEqual([]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('forwards only the station and cell the wallet registered in the app', async () => {
    for (const registration of [
      null,
      { ...APP_REGISTRATION, stationId: `mob-${'00'.repeat(16)}` },
      { ...APP_REGISTRATION, cellLatE1: 494 },
      { ...APP_REGISTRATION, cellLonE1: -1230 },
    ]) {
      const res = await request(makeApp({ deps: { findAppRegistration: async () => registration } }))
        .post('/api/station-registrar/requests').send(row());
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('STATION_NOT_REGISTERED_IN_APP');
    }
    const down = await request(makeApp({ deps: { findAppRegistration: async () => { throw new Error('db 10.0.0.5'); } } }))
      .post('/api/station-registrar/requests').send(row());
    expect(down.status).toBe(503);
    expect(JSON.stringify(down.body)).not.toContain('10.0.0.5');
    expect(upstream).not.toHaveBeenCalled();
    // The matching registration goes through, looked up by the session's wallet.
    expect((await request(makeApp()).post('/api/station-registrar/requests').send(row())).status).toBe(202);
    expect(lookups).toEqual([OWNER]);
  });

  it('refuses a position finer than the grid inside the registered cell, and forwards only the grid point', async () => {
    // Same cell (rounds to 493 / -1231) but not the grid point itself.
    for (const at of [
      { latitude: 49.31, longitude: -123.1 },
      { latitude: 49.3, longitude: -123.07 },
      { latitude: 49.2999, longitude: -123.1 },
      { latitude: 49.34, longitude: -123.14 },
    ]) {
      const res = await request(makeApp()).post('/api/station-registrar/requests').send({ ...row(), ...at });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('COORDINATES_NOT_ON_GRID');
    }
    expect(upstream).not.toHaveBeenCalled();
    // The grid point itself goes through, and only it is sent.
    expect((await request(makeApp()).post('/api/station-registrar/requests').send(row())).status).toBe(202);
    const sent = JSON.parse(String((upstream.mock.calls[0] as [URL, RequestInit])[1].body));
    expect([sent.latitude, sent.longitude]).toEqual([49.3, -123.1]);
  });

  it('by default reads the wallet from a wallet access token, as the app sends it', async () => {
    process.env.JWT_SECRET = 'test-only-jwt-secret-0123456789abcdef'; // secret-leak-ok: test-only constant
    const token = (claims: Record<string, unknown>) => jwt.sign(
      { sub: OWNER, address: OWNER, role: 'wallet', type: 'access', ...claims },
      process.env.JWT_SECRET as string,
      { algorithm: 'HS256', issuer: 'wrfcoin-platform', audience: 'wrfcoin-api', expiresIn: 900 },
    );
    const app = makeApp({ deps: { walletOf: undefined } });
    const anonymous = await request(app).post('/api/station-registrar/requests').send(row());
    expect(anonymous.status).toBe(401);
    const refresh = await request(app).post('/api/station-registrar/requests')
      .set('Authorization', `Bearer ${token({ type: 'refresh' })}`).send(row());
    expect(refresh.status).toBe(401);
    const forged = await request(app).post('/api/station-registrar/requests')
      .set('Authorization', `Bearer ${jwt.sign({ sub: OWNER, type: 'access' }, 'another-secret-0123456789abcdefghij', {
        algorithm: 'HS256', issuer: 'wrfcoin-platform', audience: 'wrfcoin-api', expiresIn: 900,
      })}`).send(row());
    expect(forged.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
    const ok = await request(app).post('/api/station-registrar/requests')
      .set('Authorization', `Bearer ${token({})}`).send(row());
    expect(ok.status).toBe(202);
    // The wallet session is not forwarded to the service.
    const headers = (upstream.mock.calls[0] as [URL, RequestInit])[1].headers as Record<string, string>;
    expect(JSON.stringify(headers).toLowerCase()).not.toContain('authorization');
  });

  it('refuses a correctly signed token that is not a wallet access token, even with the owner as subject', async () => {
    process.env.JWT_SECRET = 'test-only-jwt-secret-0123456789abcdef'; // secret-leak-ok: test-only constant
    const sign = (claims: Record<string, unknown>) => jwt.sign(
      { sub: OWNER, ...claims },
      process.env.JWT_SECRET as string,
      { algorithm: 'HS256', issuer: 'wrfcoin-platform', audience: 'wrfcoin-api', expiresIn: 900 },
    );
    const app = makeApp({ deps: { walletOf: undefined } });
    for (const claims of [
      // A social-login session: no type, no role.
      { provider: 'google', walletAddress: OWNER, smartAccountAddress: OWNER },
      // No type at all, wallet role.
      { address: OWNER, role: 'wallet' },
      // An access token of another role.
      { type: 'access', role: 'admin' },
      { type: 'access' },
    ]) {
      const res = await request(app).post('/api/station-registrar/requests')
        .set('Authorization', `Bearer ${sign(claims)}`).send(row());
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('WALLET_SESSION_REQUIRED');
    }
    expect(upstream).not.toHaveBeenCalled();
    expect(lookups).toEqual([]);
  });

  it('relays SP_STATION_UPGRADED_RECIPIENT as a permanent refusal on POST and status GET', async () => {
    upstream.mockImplementation(async () => reply(422, { ok: false, error: { code: 'SP_STATION_UPGRADED_RECIPIENT' } }));
    const app = makeApp();
    const posted = await request(app).post('/api/station-registrar/requests').send(row());
    expect(posted.status).toBe(422);
    expect(posted.body.error.code).toBe('SP_STATION_UPGRADED_RECIPIENT');
    expect(posted.body.error.message).toMatch(/already upgraded to post-quantum signing/i);
    expect(posted.body.error.message).not.toMatch(/temporarily unavailable/i);

    upstream.mockImplementation(async () => reply(200, {
      ok: true,
      data: { stationId: STATION, status: 'refused', code: 'SP_STATION_UPGRADED_RECIPIENT' },
    }));
    const status = await request(app).get(`/api/station-registrar/requests/${STATION}`);
    expect(status.status).toBe(200);
    expect(status.body.data).toEqual({
      stationId: STATION,
      status: 'refused',
      code: 'SP_STATION_UPGRADED_RECIPIENT',
    });
  });
});
