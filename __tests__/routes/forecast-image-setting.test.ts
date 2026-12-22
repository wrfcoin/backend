import express from 'express';
import request from 'supertest';

jest.mock('../../server/middleware/auth.js', () => ({
  authenticateJWT: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { createForecastJobRouter } from '../../server/routes/forecast-job-routes.js';

const NAMES = ['WRF_CONTAINER_IMAGE', 'WRF_WPS_CONTAINER_IMAGE'];
const saved = NAMES.map(name => [name, process.env[name]] as const);

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

it('answers 503 and names the setting when no forecast image is configured', async () => {
  for (const name of NAMES) delete process.env[name];
  const app = express().use(createForecastJobRouter());
  const body = {
    model: 'WRF',
    forecastHours: 12,
    resolutionKm: 10,
    domainBounds: { north: 45, south: 30, west: -120, east: -100 },
  };

  const res = await request(app).post('/forecast-jobs').send(body);
  expect(res.status).toBe(503);
  expect(res.body.error).toMatch(/WRF_\w+ is not set/);

  // A bad request is still the caller's fault.
  expect((await request(app).post('/forecast-jobs').send({ ...body, forecastHours: -1 })).status).toBe(400);
});
