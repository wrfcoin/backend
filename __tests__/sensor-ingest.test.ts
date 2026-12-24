import { signedIn } from './helpers/signed-in';
import express from 'express';
import request from 'supertest';

jest.mock('../server/middleware/auth.js', () => require('./helpers/signed-in').authStandIn());

// Mock physics-validation before importing the router
const mockValidatePhysics = jest.fn();
const mockQualityScore = jest.fn();
jest.mock('../server/services/physics-validation.js', () => ({
  validatePhysics: mockValidatePhysics,
  qualityScore: mockQualityScore,
  DEFAULT_PHYSICS_POLICY: {
    tempMinC: -89.2, tempMaxC: 70.7,
    pressureMinHpa: 870.0, pressureMaxHpa: 1085.0,
    humidityMinPct: 0.0, humidityMaxPct: 100.0,
    windSpeedMaxMs: 113.3, tempRateMaxCPerMin: 5.0,
  },
}));

const mockForward = jest.fn();
jest.mock('../server/routes/weather-commit-reveal-routes.js', () => ({ createWeatherCommitRevealService: mockForward }));

import { createSensorIngestRouter } from '../server/routes/sensor-ingest-routes.js';

type Row = Record<string, unknown>;

/** The route first looks up the caller's own wallet; `responses` answer the reads after that. */
function makeDb(later: { rows: Row[] }[], ownWallet: string | null = VALID_ADDR) {
  const responses = [{ rows: ownWallet ? [{ wallet_address: ownWallet }] : [] }, ...later];
  let call = 0;
  return {
    execute: jest.fn(async (_sql: string, _params?: unknown[]) => {
      return responses[call++] ?? { rows: [] };
    }),
  };
}

function makeApp(db: { execute: jest.Mock }, chainWaitMs?: number) {
  const app = express();
  app.use(express.json());
  app.use(signedIn());
  app.use('/api/sensors', createSensorIngestRouter(db as any, chainWaitMs));
  return app;
}

const VALID_ADDR   = '0xaBcD1234567890aBcD1234567890aBcD12345678';
const VALID_BODY   = {
  walletAddress:  VALID_ADDR,
  deviceId:       'device-001',
  latitude:       51.5,
  longitude:      -0.12,
  temperature:    20.5,
  pressure:       1013.25,
  humidity:       55,
  timestampUnix:  1700000000,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockValidatePhysics.mockReturnValue([]);
  mockQualityScore.mockReturnValue(100);
  mockForward.mockReturnValue({ commit: async () => ({}) });
});

describe('POST /api/sensors/reading', () => {
  it('accepts a valid reading with no violations', async () => {
    const db = makeDb([
      { rows: [{ '?column?': 1 }] }, // social_accounts exists
      { rows: [] },                   // INSERT
    ]);
    const app = makeApp(db);

    const res = await request(app).post('/api/sensors/reading').send(VALID_BODY);

    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(true);
    expect(res.body.qualityScore).toBe(100);
    expect(res.body.violations).toEqual([]);
    expect(res.body.chainStatus).toBe('commit_sent');
    expect(res.body.message).toMatch(/not confirmed on the chain yet/);
    expect(mockValidatePhysics).toHaveBeenCalledWith(
      expect.objectContaining({ temperatureC: 20.5, pressureHpa: 1013.25, humidityPct: 55 }),
      null,
      expect.any(Object),
    );
  });

  it('returns 403 when no social account is linked', async () => {
    const db = makeDb([{ rows: [] }]); // social_accounts empty
    const app = makeApp(db);

    const res = await request(app).post('/api/sensors/reading').send(VALID_BODY);

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/social account/);
    expect(mockValidatePhysics).not.toHaveBeenCalled();
  });

  it.each([['another wallet', '0x' + '11'.repeat(20)], ['no wallet', null]])('refuses a reading when the caller has %s', async (_what, own) => {
    const db = makeDb([], own);
    const res = await request(makeApp(db)).post('/api/sensors/reading').send(VALID_BODY);
    expect(res.status).toBe(403);
    expect(db.execute).toHaveBeenCalledTimes(1);
  });

  it('returns 400 for invalid walletAddress', async () => {
    const db = makeDb([]);
    const app = makeApp(db);

    const res = await request(app)
      .post('/api/sensors/reading')
      .send({ ...VALID_BODY, walletAddress: 'not-an-address' });

    expect(res.status).toBe(400);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('returns 400 for humidity > 100', async () => {
    const db = makeDb([]);
    const app = makeApp(db);

    const res = await request(app)
      .post('/api/sensors/reading')
      .send({ ...VALID_BODY, humidity: 105 });

    expect(res.status).toBe(400);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('accepts reading with physics violations and returns degraded quality score', async () => {
    const violation = { type: 'TemperatureOutOfRange', valueC: 100, min: -89.2, max: 70.7 };
    mockValidatePhysics.mockReturnValue([violation]);
    mockQualityScore.mockReturnValue(80);

    const db = makeDb([
      { rows: [{ '?column?': 1 }] }, // social_accounts
      { rows: [] },                   // INSERT
    ]);
    const app = makeApp(db);

    const res = await request(app)
      .post('/api/sensors/reading')
      .send({ ...VALID_BODY, temperature: 100 });

    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(true);
    expect(res.body.qualityScore).toBe(80);
    expect(res.body.violations).toHaveLength(1);
    expect(res.body.violations[0].type).toBe('TemperatureOutOfRange');
  });

  it('passes previousReading to validatePhysics for rate-of-change check', async () => {
    const db = makeDb([
      { rows: [{ '?column?': 1 }] },
      { rows: [] },
    ]);
    const app = makeApp(db);

    const prevReading = { temperature: 18, timestampUnix: 1699999940 };

    await request(app)
      .post('/api/sensors/reading')
      .send({ ...VALID_BODY, previousReading: prevReading });

    expect(mockValidatePhysics).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ temperatureC: 18, timestampUnix: 1699999940 }),
      expect.any(Object),
    );
  });

  it('stores the reading under the caller\'s own id', async () => {
    const db = makeDb([{ rows: [{ '?column?': 1 }] }, { rows: [] }]); // social account, INSERT
    const res = await request(makeApp(db)).post('/api/sensors/reading').send(VALID_BODY);

    expect(res.status).toBe(200);
    expect(db.execute.mock.calls[2][0]).toMatch(/INSERT INTO weather_submissions/);
    expect(db.execute.mock.calls[2][1]!.slice(0, 2)).toEqual([1, VALID_ADDR]);
  });

  it.each([
    ['is not set up', () => { throw new Error('not configured'); }],
    ['is down', () => ({ commit: async () => { throw new Error('offline'); } })],
  ])('says the reading is only stored when the chain connection %s', async (_what, forward) => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockForward.mockImplementation(forward as never);
    const db = makeDb([{ rows: [{ '?column?': 1 }] }, { rows: [] }]);
    const res = await request(makeApp(db)).post('/api/sensors/reading').timeout(3000).send(VALID_BODY);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      accepted: true, qualityScore: 100, violations: [],
      chainStatus: 'stored_only', message: expect.stringMatching(/^Reading stored only\./),
    });
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it('does not wait for a slow chain, and still logs a failure that comes later', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    let fail: (err: Error) => void = () => {};
    mockForward.mockReturnValue({ commit: () => new Promise((_resolve, reject) => { fail = reject; }) });
    const db = makeDb([{ rows: [{ '?column?': 1 }] }, { rows: [] }]);
    const res = await request(makeApp(db, 20)).post('/api/sensors/reading').timeout(3000).send(VALID_BODY);
    expect(res.status).toBe(200);
    expect(res.body.chainStatus).toBe('stored_only');
    expect(log).not.toHaveBeenCalled();
    fail(new Error('offline'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it('returns 400 when required fields are missing', async () => {
    const db = makeDb([]);
    const app = makeApp(db);

    const res = await request(app)
      .post('/api/sensors/reading')
      .send({ walletAddress: VALID_ADDR }); // missing deviceId, lat, lng, timestampUnix

    expect(res.status).toBe(400);
    expect(db.execute).not.toHaveBeenCalled();
  });
});

it('refuses a visitor who is not signed in', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/sensors', createSensorIngestRouter(makeDb([]) as any));
  const res = await request(app).post('/api/sensors/reading').send({});
  expect(res.status).toBe(401);
});
