/**
 * GET /api/weather/stations when the station table cannot be read (#814): a clear 503 with a code, so no client
 * can mistake a failure for "there are no stations". An empty list is only sent when there really are none.
 */
const express = require('express');
const request = require('supertest');

jest.mock('../server/utils/logger', () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock('../server/services/station-registration-service.js', () => ({ listRegisteredStations: jest.fn() }));
jest.mock('../server/db.js', () => ({ pool: { query: jest.fn() } }));
jest.mock('../server/controllers/enhanced-weather-controller', () => jest.fn().mockImplementation(() => ({ getNearbyStations: jest.fn() })));

const { listRegisteredStations } = require('../server/services/station-registration-service.js');
const { pool } = require('../server/db.js');
const { logger } = require('../server/utils/logger');
const app = express();
app.use('/api/weather', require('../server/routes/weather-routes.js'));
const saved = process.env.WRFCOIN_OPERATOR_TOKEN;
beforeEach(() => { jest.clearAllMocks(); process.env.WRFCOIN_OPERATOR_TOKEN = 'example-operator-token-value'; });
afterAll(() => { if (saved === undefined) delete process.env.WRFCOIN_OPERATOR_TOKEN; else process.env.WRFCOIN_OPERATOR_TOKEN = saved; });

const FAILURE = { error: { code: 'STATIONS_UNAVAILABLE', message: 'The station list cannot be read right now. Please try again.' } };

it.each([
  ['the database does not answer', new Error('connect ECONNREFUSED 192.0.2.1:5432')],
  ['a column is missing', new Error('column "latitude" does not exist')],
])('%s: 503 for visitors and for the operator, with no list and no detail', async (_n, error) => {
  listRegisteredStations.mockRejectedValue(error);
  for (const headers of [{}, { Authorization: 'Bearer example-operator-token-value' }]) {
    const res = await request(app).get('/api/weather/stations').set(headers);
    expect([res.status, res.body]).toEqual([503, FAILURE]);
    expect(res.headers['cache-control']).toBe('no-store');
  }
  expect(logger.warn).toHaveBeenCalledWith('Could not list contributor stations', { error: error.message });
});

it('a page cursor that cannot be looked up is the same failure, not a bad cursor', async () => {
  pool.query.mockRejectedValue(new Error('timeout'));
  const res = await request(app).get('/api/weather/stations?after=st_0123456789ab');
  expect([res.status, res.body]).toEqual([503, FAILURE]);
  expect(listRegisteredStations).not.toHaveBeenCalled();
});

it('no stations registered is still 200 with an empty list', async () => {
  listRegisteredStations.mockResolvedValue({ stations: [], nextCursor: null, hasMore: false });
  const res = await request(app).get('/api/weather/stations');
  expect([res.status, res.body]).toEqual([200, { stations: [], total: 0, hasMore: false, nextCursor: null, source: 'wrfcoin-contributors' }]);
});
