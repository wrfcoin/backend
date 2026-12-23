/**
 * A place the National Weather Service does not cover answers 404, so a page can tell it from a service that is
 * down (500). NWS is faked at the axios adapter; nothing leaves the computer.
 */
const express = require('express');
const request = require('supertest');

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() };
jest.mock('../../utils/logger', () => ({ logger: mockLogger }));
jest.mock('../../server/utils/logger', () => ({ logger: mockLogger }));
jest.mock('../../server/services/station-registration-service.js', () => ({ listRegisteredStations: jest.fn(async () => ({ stations: [], nextCursor: null, hasMore: false })) }));
jest.mock('../../server/db.js', () => ({ pool: {} }));

let answers = {};
jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  const adapter = async (config) => {
    const answer = Object.entries(answers).find(([part]) => config.url.includes(part))?.[1] ?? [500, {}];
    if (answer === 'timeout') throw new actual.AxiosError('timeout of 10000ms exceeded', 'ECONNABORTED', config);
    const [status, data] = answer;
    const response = { status, data, headers: {}, config, statusText: '' };
    if (status < 400) return response;
    throw new actual.AxiosError(`status ${status}`, 'ERR', config, null, response);
  };
  const create = (config = {}) => actual.create({ ...config, adapter });
  return Object.assign(Object.create(actual), { create, default: { ...actual, create } });
});

const app = express().use('/api/weather', require('../../server/routes/weather-routes.js'));
const POINT = [200, { properties: { forecast: 'https://api.weather.gov/gridpoints/MPX/1,1/forecast', forecastHourly: 'https://api.weather.gov/gridpoints/MPX/1,1/forecast/hourly' } }];
const problem = (name) => ({ type: `https://api.weather.gov/problems/${name}` });

beforeEach(() => {
  require('../../server/controllers/enhanced-weather-controller').noaaCache.clear();
  require('../../server/services/noaa-nws-api-service').gridPointCache.clear();
});

it.each([
  ['a point outside the United States', { '/points/': [404, problem('InvalidPoint')] }, 404],
  ['open water', { '/points/': POINT, '/gridpoints/': [404, problem('MarineForecastNotSupported')] }, 404],
  ['a grid square that is missing for a moment', { '/points/': POINT, '/gridpoints/': [404, problem('NotFound')] }, 500],
  ['a 404 that names no reason', { '/points/': [404, '<html>Not Found</html>'] }, 500],
  ['a broken answer', { '/points/': [200, '<html>'] }, 500],
  ['a service that is down', { '/points/': [503, {}] }, 500],
  ['a service with an error', { '/points/': [500, problem('InvalidPoint')] }, 500],
  ['a timeout', { '/points/': 'timeout' }, 500],
])('%s', async (_name, given, status) => {
  answers = given;
  for (const query of ['days=14', 'type=hourly&days=1']) expect((await request(app).get(`/api/weather/forecast/35.7,139.7?${query}`)).status).toBe(status);
});

it('forgets a failure and a "not covered" at once: neither is kept for the next request', async () => {
  const ask = async () => (await request(app).get('/api/weather/forecast/35.7,139.7?type=hourly&days=1')).status;
  answers = { '/points/': [503, {}] };
  expect(await ask()).toBe(500);
  answers = { '/points/': [404, problem('InvalidPoint')] };
  expect(await ask()).toBe(404);
  answers = { '/points/': POINT, '/gridpoints/': [200, { properties: { periods: [] } }] };
  expect(await ask()).toBe(200);
});
