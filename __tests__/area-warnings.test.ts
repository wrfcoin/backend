/**
 * Official warnings for a 0.1 degree square: what counts as a warning, when silence is NOT an all-clear,
 * the routes, and (with BACKFILL_TEST_PG_URL) sign-up and sending against real PostgreSQL.
 * Alerts are invented, in the shape api.weather.gov returns; the square is made up.
 */
import express from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { createWarningReader, hazardOf, parseWarning, type OfficialWarning, type WarningRead } from '../server/services/area-warnings/nws-warnings.js';
import { parseSquare } from '../server/services/area-warnings/square.js';
import { areaWarningChannels, runAreaWarningsOnce, warningMessage } from '../server/services/area-warnings/notifier.js';
import { createDeliverer } from '../server/services/payout-notify/channels.js';
import { createAreaWarningRouter, PAGE_READS_PER_MIN } from '../server/routes/area-warning-routes.js';

const NOW = Date.parse('2026-07-01T12:00:00Z');
const alert = (over: Record<string, unknown> = {}) => ({ properties: {
  id: 'urn:oid:example.1', event: 'Flash Flood Warning', status: 'Actual', messageType: 'Alert', headline: 'Flash Flood Warning until 3 PM',
  senderName: 'NWS Example', severity: 'Severe', onset: '2026-07-01T11:00:00Z', expires: '2026-07-01T13:00:00Z', ends: '2026-07-01T20:00:00Z',
  references: [], parameters: { VTEC: ['/O.NEW.KXXX.FF.W.0012.260701T1100Z-260701T2000Z/'] }, ...over,
} });

const NTFY_ON = { AREA_WARNINGS_NTFY_ENABLED: 'true', AREA_WARNINGS_NTFY_SERVER: 'https://ntfy.example.org' };
const VAPID = { AREA_WARNINGS_WEB_PUSH_ENABLED: 'true', WEB_PUSH_VAPID_PUBLIC_KEY: 'B'.repeat(87), WEB_PUSH_VAPID_PRIVATE_KEY: 'c'.repeat(43) };
const NAMES = ['AREA_WARNINGS_ENABLED', 'PAYOUT_NOTIFY_NTFY_SERVER', ...Object.keys(NTFY_ON), ...Object.keys(VAPID)];
const saved = NAMES.map(n => process.env[n]);
beforeEach(() => { for (const n of NAMES) delete process.env[n]; Object.assign(process.env, NTFY_ON, { AREA_WARNINGS_ENABLED: 'true' }); });
afterAll(() => NAMES.forEach((n, i) => { if (saved[i] === undefined) delete process.env[n]; else process.env[n] = saved[i]; }));
const PUSH = { channel: 'webpush', subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/example', keys: { p256dh: 'A'.repeat(87), auth: 'b'.repeat(22) } } };

describe('squares', () => {
  test.each([['46.8,-92.1', 46.8, -92.1], ['5,-140', 5, -140], ['-0.0,0', 0, 0]])('%s', (raw, lat, lon) => expect(parseSquare(raw)).toEqual({ lat, lon }));
  test.each(['46.81,-92.1', '46.8', '91,0', '0,181', '46.8,-92.1,1', 'a,b', '1e1,2', '', null, 5])('refused: %s', raw => expect(parseSquare(raw)).toBeNull());
});

describe('which alerts count', () => {
  test('rain, heat and wind on land; not marine, coastal, cold or unknown', () => {
    expect(['Flood Watch', 'Extreme Heat Warning', 'Heat Advisory', 'Tornado Warning', 'Wind Advisory'].map(hazardOf)).toEqual(['rain', 'heat', 'heat', 'wind', 'wind']);
    expect(['Coastal Flood Warning', 'Gale Warning', 'Wind Chill Advisory', 'Hurricane Force Wind Warning', 'Air Quality Alert'].map(hazardOf)).toEqual([null, null, null, null, null]);
  });
  test('tests, cancellations and finished warnings are left out; "ends" beats the message expiry', () => {
    expect(parseWarning(alert(), NOW)).toMatchObject({ key: 'vtec:KXXX.FF.W.0012', hazard: 'rain', endsAt: '2026-07-01T20:00:00.000Z' });
    expect(parseWarning(alert(), Date.parse('2026-07-01T14:00:00Z'))).not.toBeNull();
    for (const over of [{ status: 'Test' }, { messageType: 'Cancel' }, { ends: '2026-07-01T11:59:00Z' }]) expect(parseWarning(alert(over), NOW)).toBeNull();
    expect(() => parseWarning(alert({ ends: null, expires: null }), NOW)).toThrow();
    for (const invalid of ['0', '2026-02-30T11:00:00Z', '2026-07-01', '2026-07-01T11:00:00']) {
      expect(() => parseWarning(alert({ ends: null, expires: invalid }), NOW)).toThrow();
      expect(() => parseWarning(alert({ ends: invalid }), NOW)).toThrow();
    }
    expect(parseWarning(alert({ ends: '2026-07-01T14:00:00+01:00' }), NOW)?.endsAt).toBe('2026-07-01T13:00:00.000Z');
  });
});

test('a payout push configuration alone does not offer weather push', () => {
  const { AREA_WARNINGS_WEB_PUSH_ENABLED: _flag, ...shared } = VAPID;
  expect(areaWarningChannels(shared).webPush).toBeNull();
  expect(areaWarningChannels({ ...shared, AREA_WARNINGS_WEB_PUSH_ENABLED: '1' }).webPush).toBeNull();
  expect(areaWarningChannels(VAPID).webPush).toBeTruthy();
});

describe('reading the weather service', () => {
  test.each([
    { features: [alert({ status: null })] },
    { features: [alert({ messageType: '?' })] },
    { features: [alert({ event: ' ' })] },
    { features: [], pagination: { next: 'https://example.invalid' } },
  ])('reject an incomplete alert answer %#', async body => {
    await expect(reader(200, { status: 200, body }).read()).rejects.toThrow();
  });
  const reader = (points: number, alerts: { status: number; body?: unknown }) => {
    const urls: string[] = [];
    const read = createWarningReader({ now: () => NOW, fetchImpl: async url => {
      urls.push(url);
      return url.includes('/points/') ? { status: points, json: async () => ({}) } : { status: alerts.status, json: async () => alerts.body };
    } });
    return { read: () => read({ lat: 10, lon: -140.1 }), urls };
  };
  test('one event listed twice is one warning, and coverage is asked once a day', async () => {
    const r = reader(200, { status: 200, body: { features: [alert(), alert({ id: 'urn:oid:example.2', messageType: 'Update' })] } });
    expect(await r.read()).toMatchObject({ covered: true, warnings: [{ id: 'urn:oid:example.1' }] });
    await r.read();
    expect(r.urls).toEqual(['https://api.weather.gov/points/10,-140.1', 'https://api.weather.gov/alerts/active?point=10.0,-140.1', 'https://api.weather.gov/alerts/active?point=10.0,-140.1']);
  });
  test('outside the U.S. is "not covered", never "no warnings"', async () => {
    const r = reader(404, { status: 200, body: { features: [] } });
    expect(await r.read()).toEqual({ covered: false });
    expect(r.urls).toHaveLength(1);
  });
  test.each([['coverage error', 500, 200, { features: [] }], ['alerts error', 200, 503, {}], ['no list in the answer', 200, 200, {}], ['a broken warning', 200, 200, { features: [alert({ id: null })] }]])(
    '%s is an error, never an all-clear', async (_n, points, status, body) => { await expect(reader(points, { status, body }).read()).rejects.toThrow(); });
  test('a finer position never leaves this process', async () => {
    const fetchImpl = jest.fn();
    await expect(createWarningReader({ fetchImpl: fetchImpl as any })({ lat: 10.04, lon: -140.1 })).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

const warning: OfficialWarning = parseWarning(alert(), NOW)!;
const covered = (warnings: OfficialWarning[] = [warning]): WarningRead => ({ covered: true, warnings });
const app = (deps: any) => { const a = express(); a.use('/api/area-warnings', createAreaWarningRouter({ rateLimit: null, now: () => NOW, ...deps })); return a; };
const noPool = { connect: async () => { throw new Error('the database must not be used'); } };

describe('routes without a database', () => {
  test('off: 503 and no read', async () => {
    delete process.env.AREA_WARNINGS_ENABLED;
    const read = jest.fn();
    expect((await request(app({ read, pool: noPool })).get('/api/area-warnings/10.0,-140.1')).status).toBe(503);
    expect((await request(app({ read, pool: noPool })).post('/api/area-warnings/subscriptions').send({})).status).toBe(503);
    expect(read).not.toHaveBeenCalled();
  });
  test('shows warnings with the time of the check and the official page; views of one square share a read', async () => {
    const read = jest.fn(async () => covered());
    const a = app({ read, pool: noPool });
    const r = await request(a).get('/api/area-warnings/10.0,-140.1');
    expect(r.body).toMatchObject({ covered: true, checkedAt: '2026-07-01T12:00:00.000Z', officialUrl: 'https://forecast.weather.gov/MapClick.php?lat=10.0&lon=-140.1', warnings: [{ event: 'Flash Flood Warning' }] });
    await request(a).get('/api/area-warnings/10,-140.1');
    expect(read).toHaveBeenCalledTimes(1);
  });
  test('a warning that ended since the shared read is no longer shown', async () => {
    let t = Date.parse('2026-07-01T19:58:00Z');
    const a = app({ read: async () => covered(), pool: noPool, now: () => t });
    expect((await request(a).get('/api/area-warnings/10,-140.1')).body.warnings).toHaveLength(1);
    t += 3 * 60_000;
    expect((await request(a).get('/api/area-warnings/10,-140.1')).body.warnings).toHaveLength(0);
  });
  test('a failed read says "could not be checked" and is tried again', async () => {
    const read = jest.fn(async () => { throw new Error('x'); });
    const a = app({ read, pool: noPool });
    const r = await request(a).get('/api/area-warnings/10,-140.1');
    expect([r.status, r.body.error.code]).toEqual([502, 'WARNINGS_NOT_CHECKED']);
    await request(a).get('/api/area-warnings/10,-140.1');
    expect(read).toHaveBeenCalledTimes(2);
  });
  test('page views have a total read budget', async () => {
    const read = jest.fn(async () => covered());
    const a = app({ read, pool: noPool });
    for (let i = 0; i < PAGE_READS_PER_MIN; i++) await request(a).get(`/api/area-warnings/${i},0`);
    const r = await request(a).get('/api/area-warnings/50,0');
    expect([r.status, r.body.error.code, read.mock.calls.length]).toEqual([503, 'WARNINGS_BUSY', PAGE_READS_PER_MIN]);
  });
  test.each([
    ['a finer position', { square: '10.04,-140.1' }], ['no hazard', { hazards: [] }], ['unknown hazard', { hazards: ['snow'] }],
    ['a web address of their own', { channel: 'webhook', url: 'https://example.invalid' }], ['a short topic', { topic: 'x' }],
  ])('sign-up refuses %s', async (_n, over) => {
    const r = await request(app({ read: async () => covered(), pool: noPool })).post('/api/area-warnings/subscriptions')
      .send({ square: '10,-140.1', hazards: ['rain'], channel: 'ntfy', topic: 'example-topic-000001', ...over });
    expect(r.status).toBe(400);
  });
  test('sign-up is refused where the weather service has no coverage', async () => {
    const r = await request(app({ read: async () => ({ covered: false }), pool: noPool })).post('/api/area-warnings/subscriptions')
      .send({ square: '10,-140.1', hazards: ['rain'], channel: 'ntfy', topic: 'example-topic-000001' });
    expect([r.status, r.body.error.code]).toEqual([409, 'AREA_NOT_COVERED']);
  });
});

describe('ntfy is its own choice', () => {
  test.each<[string, Record<string, string>, string | null]>([
    ['nothing set', {}, null],
    ['only the payout server set', { PAYOUT_NOTIFY_NTFY_SERVER: 'https://pay.example.org' }, null],
    ['switched on without a server', { AREA_WARNINGS_NTFY_ENABLED: 'true', PAYOUT_NOTIFY_NTFY_SERVER: 'https://pay.example.org' }, null],
    ['a server but not switched on', { AREA_WARNINGS_NTFY_SERVER: 'https://ntfy.example.org' }, null],
    ['ntfy.sh', { ...NTFY_ON, AREA_WARNINGS_NTFY_SERVER: 'https://ntfy.sh' }, null],
    ['ntfy.sh, spelled differently', { ...NTFY_ON, AREA_WARNINGS_NTFY_SERVER: 'https://NTFY.sh./' }, null],
    ['not https', { ...NTFY_ON, AREA_WARNINGS_NTFY_SERVER: 'http://ntfy.example.org' }, null],
    ['switched on with its own server', NTFY_ON, 'https://ntfy.example.org'],
  ])('%s', (_n, env, want) => expect(areaWarningChannels(env).ntfyServer).toBe(want));

  test('off: the page is told so and a sign-up is refused before anything is read or stored', async () => {
    delete process.env.AREA_WARNINGS_NTFY_ENABLED;
    const read = jest.fn(async () => covered());
    const a = app({ read, pool: noPool });
    const r = await request(a).post('/api/area-warnings/subscriptions').send({ square: '10,-140.1', hazards: ['rain'], channel: 'ntfy', topic: 'example-topic-000001' });
    expect([r.status, r.body.error.code, read.mock.calls.length]).toEqual([409, 'CHANNEL_UNAVAILABLE', 0]);
    expect((await request(a).get('/api/area-warnings/10,-140.1')).body.notify.ntfyServer).toBeNull();
  });
});

test('a warning is pushed as urgent and kept no longer than it is in force; a payout message is unchanged', async () => {
  const send = jest.fn(async (..._a: any[]) => ({ statusCode: 201 }));
  const d = createDeliverer({ config: () => areaWarningChannels(VAPID), sendWebPush: send as any });
  const target = { channel: 'webpush' as const, target: PUSH.subscription.endpoint, p256dh: PUSH.subscription.keys.p256dh, auth: PUSH.subscription.keys.auth };
  const at = async (now: string) => { await d.deliver(target, warningMessage({ lat: 10, lon: -140.1 }, warning, Date.parse(now))); return send.mock.calls.at(-1)!; };
  const [, payload, options] = await at('2026-07-01T19:30:00.500Z'); // ends 20:00
  expect(options).toMatchObject({ urgency: 'high', TTL: 1799 });
  expect(Object.keys(JSON.parse(payload)).sort()).toEqual(['body', 'tag', 'title', 'url']);
  expect((await at('2026-06-29T20:00:00Z'))[2]).toMatchObject({ TTL: 2 * 86400 });
  expect((await at('2026-07-01T20:00:05Z'))[2]).toMatchObject({ TTL: 0 });
  await d.deliver(target, { title: 't', body: 'b', url: 'u', tag: 'payout' });
  expect(send.mock.calls.at(-1)![2]).toMatchObject({ urgency: 'normal', TTL: 86400 });
});

test('the message leads with the official page and never promises delivery', () => {
  const m = warningMessage({ lat: 10, lon: -140.1 }, { ...warning, event: 'Flash Flood Warning\r\nX: é' }, NOW);
  expect(m.body.startsWith('Official: https://forecast.weather.gov/')).toBe(true);
  expect(m.body).toContain('can arrive late');
  expect(m.title).toMatch(/^[\x20-\x7e]*$/); // goes out as an HTTP header
});

test.each([['deferred', 0], ['limited', 0], ['failed', 1]] as const)('a warning that comes back "%s" is taken back; failures counted: %d', async (outcome, failures) => {
  const sqls: string[] = [];
  const query = async (sql: string) => {
    sqls.push(sql);
    if (sql.startsWith('SELECT DISTINCT')) return { rows: [{ lat_e1: 100, lon_e1: -1401 }] };
    if (sql.startsWith('SELECT id')) return { rows: [{ id: '1', hazards: [warning.hazard], channel: 'ntfy', target: 'example-topic-000001', p256dh: null, auth: null }] };
    return { rows: sql.startsWith('INSERT') ? [{ warning_key: warning.key }] : [] };
  };
  const pool = { connect: async () => ({ query, release: () => {} }) };
  const summary = await runAreaWarningsOnce({ pool: pool as any, deliverer: { deliver: async () => outcome }, read: async () => covered(), sleep: async () => {} });
  expect(summary).toMatchObject({ sent: 0, deferred: 1 - failures, failed: failures });
  expect(sqls.filter(q => q.startsWith('DELETE FROM area_warning_sent WHERE subscription_id'))).toHaveLength(1);
  expect(sqls.filter(q => q.includes('consecutive_failures+1'))).toHaveLength(failures);
});

test('a paused channel does not consume a warning or count against the subscription', async () => {
  const query = async (sql: string) => {
    if (sql.startsWith('SELECT DISTINCT')) return { rows: [{ lat_e1: 100, lon_e1: -1401 }] };
    if (sql.startsWith('SELECT id')) return { rows: [{ id: '1', hazards: [warning.hazard], channel: 'webpush' }] };
    if (sql.startsWith('DELETE FROM area_warning_sent WHERE sent_at')) return { rows: [] };
    throw new Error('unexpected write to a paused subscription');
  };
  const pool = { connect: async () => ({ query, release: () => {} }) };
  const deliver = jest.fn(async () => 'failed' as const);
  const summary = await runAreaWarningsOnce({
    pool: pool as any, channels: areaWarningChannels(NTFY_ON), read: async () => covered(), deliverer: { deliver },
  });
  expect(summary).toMatchObject({ squares: 1, failed: 0, sent: 0 });
  expect(deliver).not.toHaveBeenCalled();
});

const url = process.env.BACKFILL_TEST_PG_URL;
(url ? describe : describe.skip)('real PostgreSQL', () => {
  const schema = 'area_warnings_test';
  const pool = new Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  let sent: Array<{ target: string; title: string }> = [];
  let outcome: 'delivered' | 'gone' | 'failed' | 'deferred' | 'limited' = 'delivered';
  const deliverer = { deliver: async (s: any, m: any) => { sent.push({ target: s.target, title: m.title }); return outcome; } };
  const post = (path: string, body: any) => request(app({ pool, deliverer, read: async () => covered([]) })).post(`/api/area-warnings/${path}`).send(body);
  const sub = (topic: string, over = {}) => post('subscriptions', { square: '10,-140.1', hazards: ['rain'], channel: 'ntfy', topic, ...over });
  const pass = (read: () => Promise<WarningRead>) => runAreaWarningsOnce({ pool: pool as any, deliverer, read, sleep: async () => {} });
  const T1 = 'example-topic-000001';

  beforeAll(async () => { await pool.query(`CREATE SCHEMA ${schema}`); await pool.query(readFileSync('drizzle/migrations/0056_area_warnings.sql', 'utf8')); });
  afterAll(async () => { await pool.query(`DROP SCHEMA ${schema} CASCADE`); await pool.end(); });
  beforeEach(async () => { await pool.query('TRUNCATE area_warning_subscriptions CASCADE'); sent = []; outcome = 'delivered'; });

  test('sign up, confirm once, change the kinds, stop', async () => {
    expect((await sub(T1)).body).toEqual({ success: true, square: '10.0,-140.1', hazards: ['rain'], confirmed: true });
    expect((await sub(T1, { hazards: ['wind', 'heat'] })).body).toMatchObject({ hazards: ['heat', 'wind'], confirmed: null });
    expect(sent).toHaveLength(1);
    expect((await pool.query('SELECT lat_e1, lon_e1, hazards FROM area_warning_subscriptions')).rows).toEqual([{ lat_e1: 100, lon_e1: -1401, hazards: ['heat', 'wind'] }]);
    expect((await post('unsubscribe', { channel: 'ntfy', topic: 'example-topic-other' })).body.removed).toBe(0);
    expect((await post('unsubscribe', { channel: 'ntfy', topic: T1, square: '11,-140.1' })).body.removed).toBe(0);
    expect((await post('unsubscribe', { channel: 'ntfy', topic: T1 })).body.removed).toBe(1);
  });
  test.each(['gone', 'failed'] as const)('a first message that comes back "%s" leaves nothing stored', async result => {
    Object.assign(process.env, VAPID);
    outcome = result;
    const r = await post('subscriptions', { square: '10,-140.1', hazards: ['rain'], ...PUSH });
    expect([r.status, r.body.error.code]).toEqual([409, 'CHANNEL_REJECTED']);
    expect((await pool.query('SELECT 1 FROM area_warning_subscriptions')).rows).toEqual([]);
  });
  test('a refused first message leaves this browser\'s other areas alone', async () => {
    await sub(T1); outcome = 'failed';
    await sub(T1, { square: '11,-140.1' });
    expect((await pool.query('SELECT lat_e1 FROM area_warning_subscriptions')).rows).toEqual([{ lat_e1: 100 }]);
  });
  test.each(['deferred', 'limited'] as const)('a first message that is only held back (%s) keeps the sign-up', async held => {
    outcome = held;
    const r = await sub(T1);
    expect([r.status, r.body.confirmed]).toEqual([201, false]);
    expect((await pool.query('SELECT 1 FROM area_warning_subscriptions')).rows).toHaveLength(1);
  });
  test('one that fails ten times in a row gives its place back', async () => {
    await sub(T1); outcome = 'failed';
    for (let i = 0; i < 9; i++) await pass(async () => covered());
    expect((await pool.query('SELECT consecutive_failures AS n FROM area_warning_subscriptions')).rows).toEqual([{ n: 9 }]);
    await pass(async () => covered());
    expect((await pool.query('SELECT 1 FROM area_warning_subscriptions')).rows).toEqual([]);
  });
  test('at most three areas for one topic, also when asked at once', async () => {
    const codes = await Promise.all([1, 2, 3, 4, 5].map(async i => (await sub(T1, { square: `${i},0` })).status));
    expect(codes.sort()).toEqual([201, 201, 201, 409, 409]);
  });
  test('each warning once, only the chosen kinds, and updates are not news', async () => {
    await sub(T1); await sub('example-topic-000002', { hazards: ['heat'] }); sent = [];
    expect(await pass(async () => covered())).toMatchObject({ squares: 1, sent: 1 });
    await pass(async () => covered([{ ...warning, id: 'urn:oid:example.9' }]));
    expect(sent).toEqual([{ target: T1, title: 'Flash Flood Warning' }]);
    // Without an event number, an update is recognised by the message it replaces.
    const plain = { ...warning, id: 'a', key: 'a' };
    await pass(async () => covered([plain]));
    await pass(async () => covered([{ ...plain, id: 'b', key: 'b', replaces: ['a'] }]));
    expect(sent).toHaveLength(2);
  });
  test('two passes at once send it once', async () => {
    await sub(T1); sent = [];
    await Promise.all([pass(async () => covered()), pass(async () => covered())]);
    expect(sent).toHaveLength(1);
  });
  test.each(['deferred', 'limited'] as const)('a message that is only held back (%s) is tried again and never counts against the person', async held => {
    await sub(T1); outcome = held;
    expect(await pass(async () => covered())).toMatchObject({ deferred: 1, sent: 0 });
    outcome = 'delivered';
    expect(await pass(async () => covered())).toMatchObject({ sent: 1 });
    expect((await pool.query('SELECT consecutive_failures AS n FROM area_warning_subscriptions')).rows).toEqual([{ n: 0 }]);
  });
  test('a dropped browser is removed; a failed read sends nothing and is counted', async () => {
    await sub(T1); sent = [];
    expect(await pass(async () => { throw new Error('x'); })).toMatchObject({ readFailures: 1, sent: 0 });
    expect(sent).toEqual([]);
    outcome = 'gone';
    await pass(async () => covered());
    expect((await pool.query('SELECT 1 FROM area_warning_subscriptions')).rows).toEqual([]);
  });
});
