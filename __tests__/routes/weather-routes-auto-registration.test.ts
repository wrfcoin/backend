/**
 * POST/GET /api/weather/stations/:id/chain-registration/auto and the automatic
 * request after an ownership proof: off (404 before any session check) unless the
 * switch is on; on, both need the owner's session and pass the JWT address (never
 * a body field) and the visitor's address to the service. Made-up ids only.
 */
const express = require('express');
const request = require('supertest');

jest.mock('../../server/utils/logger', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

let mockUser: { address: string } | null = null;
jest.mock('../../server/middleware/auth-middleware.js', () => ({
  authenticateToken: (req: any, res: any, next: any) => {
    if (!mockUser) return res.status(401).json({ error: 'unauthenticated' });
    req.user = mockUser;
    return next();
  },
}));

const mockClient = {
  query: jest.fn(async (sql: string) => { if (sql === 'BEGIN') mockOrder.push('BEGIN'); return { rows: [] }; }),
  release: jest.fn(),
};
jest.mock('../../server/db.js', () => ({ pool: { query: jest.fn(), connect: async () => mockClient } }));
const mockOrder: string[] = [];
const mockRegister = jest.fn(async () => { mockOrder.push('register'); return { status: 201, body: { stationId: 'pws-0123456789abcdef' } }; });
jest.mock('../../server/services/station-registration-service.js', () => ({
  registerStation: (...a: unknown[]) => (mockRegister as any)(...a),
}));

const mockSubmit = jest.fn();
jest.mock('../../server/services/website-station-chain-registration.js', () => ({
  websiteStationChainRegistrationEnabled: () => true,
  resolveWebsiteStationChain: () => ({ chainId: '888', networkId: 'testnet' }),
  newNeutralStationId: () => 'pws-0123456789abcdef',
  submitOwnershipProof: (...a: unknown[]) => mockSubmit(...a),
  getChainRegistrationStatus: jest.fn(),
}));

let mockAutoEnabled = true;
let mockConfig: object | null = { configured: true };
const mockRequest = jest.fn();
const mockRead = jest.fn();
jest.mock('../../server/services/website-station-auto-registration.js', () => ({
  websiteStationAutoRegistrationEnabled: () => mockAutoEnabled,
  resolveAutoRegistrationConfig: () => mockConfig,
  fetchRegistrarTransport: () => 'transport',
  requestAutoRegistration: (...a: unknown[]) => mockRequest(...a),
  readAutoRegistrationStatus: (...a: unknown[]) => mockRead(...a),
  releaseStaleStationClaim: (...a: unknown[]) => mockRelease(...a),
}));
const mockRelease = jest.fn(async () => { mockOrder.push('release'); return 'released'; });
jest.mock('../../server/services/station-ownership-verifiers.js', () => ({
  defaultOwnershipVerifiers: () => new Map(),
}));

jest.mock('../../server/controllers/enhanced-weather-controller', () =>
  jest.fn().mockImplementation(() => ({ getNearbyStations: jest.fn(), getWeatherAlerts: jest.fn(), getServicesHealth: jest.fn() }))
);

const weatherRoutes = require('../../server/routes/weather-routes.js');
const app = () => {
  const a = express();
  a.use(express.json());
  a.use('/api/weather', weatherRoutes);
  return a;
};

const ID = 'pws-0123456789abcdef';
const OWNER = '0x' + 'a'.repeat(40);
const path = `/api/weather/stations/${ID}/chain-registration/auto`;
const ENV = process.env.API_KEY_ENCRYPTION_KEY;

beforeAll(() => { process.env.API_KEY_ENCRYPTION_KEY = 'ab'.repeat(32); });
afterAll(() => { process.env.API_KEY_ENCRYPTION_KEY = ENV; });
beforeEach(() => {
  mockUser = { address: OWNER };
  mockAutoEnabled = true;
  mockConfig = { configured: true };
  mockRequest.mockReset();
  mockRead.mockReset();
  mockSubmit.mockReset();
});

describe('switched off', () => {
  test('404 for everyone, signed in or not, and the service is never called', async () => {
    mockAutoEnabled = false;
    await request(app()).post(path).expect(404);
    await request(app()).get(path).expect(404);
    mockUser = null;
    await request(app()).get(path).expect(404);
    expect(mockRequest).not.toHaveBeenCalled();
    expect(mockRead).not.toHaveBeenCalled();
  });
});

describe('switched on', () => {
  test('signed out: 401, the service is never called', async () => {
    mockUser = null;
    await request(app()).post(path).expect(401);
    await request(app()).get(path).expect(401);
    expect(mockRequest).not.toHaveBeenCalled();
    expect(mockRead).not.toHaveBeenCalled();
  });

  test('the owner session address goes to the service, never a body field', async () => {
    mockRequest.mockResolvedValue({ status: 202, body: { success: true, autoRegistration: { stationId: ID, status: 'held' } } });
    mockRead.mockResolvedValue({ status: 200, body: { success: true, autoRegistration: { stationId: ID, status: 'held' } } });
    const posted = await request(app()).post(path).send({ owner_address: '0x' + 'b'.repeat(40) }).expect(202);
    expect(posted.body.autoRegistration.status).toBe('held');
    expect(mockRequest.mock.calls[0][1]).toBe(OWNER);
    expect(mockRequest.mock.calls[0][2]).toBe(ID);
    expect(typeof mockRequest.mock.calls[0][3]).toBe('string');
    await request(app()).get(path).expect(200);
    expect(mockRead.mock.calls[0].slice(1)).toEqual([OWNER, ID]);
  });

  test('a non-neutral id is a 404; a missing configuration is a 503', async () => {
    await request(app()).get('/api/weather/stations/my-backyard/chain-registration/auto').expect(404);
    mockConfig = null;
    const r = await request(app()).post(path).expect(503);
    expect(r.body.error?.code ?? r.body.code).toBe('AUTO_REGISTRATION_OFF');
    expect(mockRequest).not.toHaveBeenCalled();
  });

  test('a stored proof triggers one automatic request, and its answer rides along', async () => {
    mockSubmit.mockResolvedValue({ status: 200, body: { chainRegistration: { state: 'waiting', stationId: ID } } });
    mockRequest.mockResolvedValue({ status: 202, body: { success: true, autoRegistration: { stationId: ID, status: 'held' } } });
    const r = await request(app()).post(`/api/weather/stations/${ID}/ownership-proof`)
      .send({ owner_pubkey: 'ab'.repeat(32), owner_signature: 'cd'.repeat(64) }).expect(200);
    expect(r.body.autoRegistration).toEqual({ stationId: ID, status: 'held' });
    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(mockRequest.mock.calls[0][1]).toBe(OWNER);
  });

  test('a stored proof with the switch off makes no request', async () => {
    mockAutoEnabled = false;
    mockConfig = null;
    mockSubmit.mockResolvedValue({ status: 200, body: { chainRegistration: { state: 'waiting', stationId: ID } } });
    const r = await request(app()).post(`/api/weather/stations/${ID}/ownership-proof`)
      .send({ owner_pubkey: 'ab'.repeat(32), owner_signature: 'cd'.repeat(64) }).expect(200);
    expect(r.body.autoRegistration).toBeUndefined();
    expect(mockRequest).not.toHaveBeenCalled();
  });
});

describe('POST /stations: a stale device claim is checked before the registration', () => {
  const SWITCH = 'WEBSITE_STATION_AUTO_REGISTRATION_ENABLED';
  const saved = process.env[SWITCH];
  beforeEach(() => {
    mockOrder.length = 0;
    mockRelease.mockClear();
    mockRegister.mockClear();
    process.env[SWITCH] = 'true';
  });
  afterAll(() => { if (saved === undefined) delete process.env[SWITCH]; else process.env[SWITCH] = saved; });

  test('an update of an existing station: release is asked first, for the session wallet, outside the transaction', async () => {
    await request(app()).post('/api/weather/stations').send({ name: 'fixture', stationId: ID }).expect(201);
    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect((mockRelease.mock.calls[0] as unknown[]).slice(1)).toEqual([OWNER, ID]);
    // The release (a network call) comes before the transaction begins.
    expect(mockOrder).toEqual(['release', 'BEGIN', 'register']);
  });

  test('the station id is trimmed as the registration trims it', async () => {
    await request(app()).post('/api/weather/stations').send({ name: 'fixture', stationId: `  ${ID}\t` }).expect(201);
    expect((mockRelease.mock.calls[0] as unknown[]).slice(1)).toEqual([OWNER, ID]);
    mockRelease.mockClear();
    await request(app()).post('/api/weather/stations').send({ name: 'fixture', stationId: '   ' }).expect(201);
    expect(mockRelease).not.toHaveBeenCalled();
  });

  test('not asked for a new station, with the switch off, or when release fails (registration still decides)', async () => {
    await request(app()).post('/api/weather/stations').send({ name: 'fixture' }).expect(201);
    process.env[SWITCH] = 'false';
    await request(app()).post('/api/weather/stations').send({ name: 'fixture', stationId: ID }).expect(201);
    expect(mockRelease).not.toHaveBeenCalled();
    process.env[SWITCH] = 'true';
    mockRelease.mockImplementationOnce(async () => { throw new Error('registrar down'); });
    await request(app()).post('/api/weather/stations').send({ name: 'fixture', stationId: ID }).expect(201);
    expect(mockRegister).toHaveBeenCalledTimes(3);
  });
});
