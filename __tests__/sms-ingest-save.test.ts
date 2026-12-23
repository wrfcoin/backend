/**
 * Text-message readings: saved first, thanked after, one row per message id, and the sender's number and the
 * text never reach the table, a log line or anything that runs after the route. Numbers and ids are invented.
 */
import { readFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { Pool } from 'pg';

const mockQuery = jest.fn();
const logged: unknown[] = [];
jest.mock('../database/connection', () => ({ executeQuery: (...a: unknown[]) => mockQuery(...a), db: { execute: (...a: unknown[]) => mockQuery(...a) } }));
jest.mock('../utils/logger', () => {
  const log = (...a: unknown[]) => { logged.push(a); };
  const l = { info: log, warn: log, error: log, debug: log };
  return { createLogger: () => l, appLogger: l, log, logger: l };
});
jest.mock('../server/utils/logger', () => {
  const log = (...a: unknown[]) => { logged.push(a); };
  const l = { info: log, warn: log, error: log, debug: log };
  return { createLogger: () => l, appLogger: l, log, logger: l };
});
import router from '../server/routes/sms-ingest-routes.js';

const TOKEN = 'synthetic-twilio-token-for-tests-0123';
const URL_ = 'http://localhost:3001/api/sms/ingest';
const FROM = '+15550001234';
const TEXT = 'T:21.5 H:60 greetings from example';
const sid = (n: number) => `SM${n.toString(16).padStart(32, '0')}`;

let bodyAfter: unknown;
const app = express();
app.use(express.urlencoded({ extended: false }));
app.use((req, res, next) => { res.on('finish', () => { bodyAfter = req.body; }); next(); });
app.use('/api/sms', router);
const send = (params: Record<string, string>, signature?: string) => request(app).post('/api/sms/ingest').type('form')
  .set('x-twilio-signature', signature ?? require('twilio').getExpectedTwilioSignature(TOKEN, URL_, params)).send(params);
const message = (n: number, over: Record<string, string> = {}) => ({ From: FROM, Body: TEXT, MessageSid: sid(n), ...over });

beforeEach(() => { process.env.TWILIO_AUTH_TOKEN = TOKEN; process.env.TWILIO_WEBHOOK_URL = URL_; mockQuery.mockReset(); logged.length = 0; bodyAfter = undefined; });
afterAll(() => { delete process.env.TWILIO_AUTH_TOKEN; delete process.env.TWILIO_WEBHOOK_URL; });
afterEach(() => {
  const seen = JSON.stringify([logged, bodyAfter, mockQuery.mock.calls]);
  expect(seen).not.toContain('5550001234');
  expect(seen).not.toContain('greetings');
});

describe('thanks only for a saved reading', () => {
  it('waits for the write before answering', async () => {
    let written = false;
    mockQuery.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 50)); written = true; return { rows: [] }; });
    const res = await send(message(1));
    expect(written).toBe(true);
    expect(res.text).toContain('Thank you');
  });
  it('a failed write is not thanked', async () => {
    mockQuery.mockRejectedValue(Object.assign(new Error(`relation missing ${FROM} ${TEXT}`), { code: '42P01' }));
    const res = await send(message(1));
    expect(res.status).toBe(500);
    expect(res.text).toMatch(/not saved/);
    expect(res.text).not.toMatch(/thank|received/i);
    expect(JSON.stringify(logged)).toContain('42P01'); // enough to act on, without the driver's own text
  });
  it.each([['no message id', { MessageSid: '' }], ['a malformed message id', { MessageSid: 'SM1; drop' }]])('%s cannot be saved once, so it is refused', async (_n, over) => {
    const res = await send(message(1, over));
    expect(res.status).toBe(400);
    expect(res.text).not.toMatch(/thank/i);
    expect(mockQuery).not.toHaveBeenCalled();
  });
  it('a text without weather, and a bad signature, save nothing and leave no trace', async () => {
    expect((await send(message(1, { Body: 'greetings' }))).text).toContain('Could not parse');
    expect((await send(message(1), 'bad')).status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

const url = process.env.BACKFILL_TEST_PG_URL;
(url ? describe : describe.skip)('real PostgreSQL', () => {
  const schema = 'sms_readings_test';
  const pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
  beforeAll(async () => { await pool.query(`CREATE SCHEMA ${schema}`); await pool.query(readFileSync('drizzle/migrations/0054_sms_weather_readings.sql', 'utf8')); });
  afterAll(async () => { await pool.query(`DROP SCHEMA ${schema} CASCADE`); await pool.end(); });
  beforeEach(() => { mockQuery.mockImplementation((sql: string, params: unknown[]) => pool.query(sql, params as any[])); });

  it('one message delivered twice, even at once, is one row with the parsed values only', async () => {
    const both = await Promise.all([send(message(7)), send(message(7))]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    for (const r of both) expect(r.text).toContain('Thank you');
    await send(message(8, { Body: 'P:1013' }));
    const rows = (await pool.query('SELECT * FROM sms_weather_readings ORDER BY message_id')).rows;
    expect(rows).toEqual([
      { message_id: sid(7), temperature_c: 21.5, humidity_percent: 60, pressure_hpa: null, wind_speed_ms: null, received_at: expect.any(Date) },
      { message_id: sid(8), temperature_c: null, humidity_percent: null, pressure_hpa: 1013, wind_speed_ms: null, received_at: expect.any(Date) },
    ]);
  });
});
