/** The daily limit for ntfy messages through the public server. No network; invented addresses and topics. */
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { createDeliverer, type StoredSubscription } from '../server/services/payout-notify/channels.js';
import {
  NTFY_DAILY_MAX, NTFY_DAILY_PER_WALLET, NTFY_DAILY_TESTS, createNtfyLimiter, isPublicNtfy, type LimitRedis,
} from '../server/services/payout-notify/ntfy-limit.js';
import { deliverAll } from '../server/services/payout-notify/watcher.js';
import { createPayoutNotificationRouter } from '../server/routes/payout-notification-routes.js';
import { areaWarningChannels } from '../server/services/area-warnings/notifier.js';

const HOUR = 3_600_000;
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const sub = (wallet: number, topic = 'example-topic-000001'): StoredSubscription => ({ id: '1', address: addr(wallet), channel: 'ntfy', target: topic, p256dh: null, auth: null });
const msg = { title: 't', body: 'b', url: 'https://example.org/', tag: 'x' };

/** What the two Redis commands do; every command yields first, so parallel callers really interleave. */
function fakeRedis(store = new Map<string, string>()): LimitRedis {
  return {
    async get(key) { await Promise.resolve(); return store.get(key) ?? null; },
    async eval(_script, _n, key, before, next) {
      await Promise.resolve();
      if ((store.get(String(key)) ?? '') !== before) return 0;
      store.set(String(key), String(next));
      return 1;
    },
  };
}
const saved = { server: process.env.PAYOUT_NOTIFY_NTFY_SERVER, on: process.env.PAYOUT_NOTIFY_ENABLED, jwt: process.env.JWT_SECRET };
const put = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
beforeEach(() => { delete process.env.PAYOUT_NOTIFY_NTFY_SERVER; });
afterAll(() => { put('PAYOUT_NOTIFY_NTFY_SERVER', saved.server); put('PAYOUT_NOTIFY_ENABLED', saved.on); put('JWT_SECRET', saved.jwt); });

function setup(store = new Map<string, string>()) {
  let at = Date.parse('2026-07-01T00:00:00Z');
  const fetchImpl = jest.fn(async (..._a: any[]) => ({ status: 200 }));
  const make = () => createDeliverer({ fetchImpl, ntfyLimiter: createNtfyLimiter(() => fakeRedis(store), () => at) });
  return { d: make(), restart: make, fetchImpl, store, pass: (ms: number) => { at += ms; } };
}

test('fifty messages in any 24 hours, whoever they are for', async () => {
  const s = setup();
  for (let i = 0; i < NTFY_DAILY_MAX; i++) { expect(await s.d.deliver(sub(i), msg)).toBe('delivered'); s.pass(60_000); }
  expect(await s.d.deliver(sub(900), msg)).toBe('limited');
  expect(s.fetchImpl).toHaveBeenCalledTimes(50);
  // The first one leaves the count exactly a day after it was sent, not at midnight.
  s.pass(24 * HOUR - 50 * 60_000 - 1);
  expect(await s.d.deliver(sub(900), msg)).toBe('limited');
  s.pass(1);
  expect(await s.d.deliver(sub(900), msg)).toBe('delivered');
  expect(await s.d.deliver(sub(901), msg)).toBe('limited');
});

test('tests may use ten of the fifty; payouts go on', async () => {
  const s = setup();
  for (let i = 0; i < NTFY_DAILY_TESTS; i++) expect(await s.d.deliver(sub(i), msg, 'test')).toBe('delivered');
  expect(await s.d.deliver(sub(900), msg, 'test')).toBe('limited');
  expect(await s.d.deliver(sub(900), msg)).toBe('delivered');
});

test('one wallet gets five in total, over all its topics, tests included', async () => {
  const s = setup();
  for (let i = 0; i < NTFY_DAILY_PER_WALLET; i++) expect(await s.d.deliver(sub(0xabc, `example-topic-00000${i}`), msg, i < 2 ? 'test' : 'payout')).toBe('delivered');
  expect(await s.d.deliver({ ...sub(0xabc, 'example-topic-000009'), address: `0x${addr(0xabc).slice(2).toUpperCase()}` }, msg)).toBe('limited');
  expect(await s.d.deliver(sub(2), msg)).toBe('delivered');
});

test('a restart does not start a new count, and parallel senders cannot pass it together', async () => {
  const s = setup();
  const two = s.restart();
  const outcomes = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? s.d : two).deliver(sub(1), msg)));
  expect(outcomes.filter(o => o === 'delivered')).toHaveLength(NTFY_DAILY_PER_WALLET);
  expect(await s.restart().deliver(sub(1), msg)).toBe('limited');
  expect(s.fetchImpl).toHaveBeenCalledTimes(NTFY_DAILY_PER_WALLET);
});

test('a message that failed stays counted; the record holds no wallet address', async () => {
  const s = setup();
  s.fetchImpl.mockResolvedValue({ status: 503 });
  for (let i = 0; i < NTFY_DAILY_PER_WALLET; i++) expect(await s.d.deliver(sub(1), msg)).toBe('deferred');
  expect(await s.d.deliver(sub(1), msg)).toBe('limited');
  expect(JSON.stringify([...s.store])).not.toContain(addr(1).slice(2));
});

test('a clock set back a little keeps the count; one that had jumped far ahead cannot block it', async () => {
  const s = setup();
  for (let i = 0; i < NTFY_DAILY_MAX; i++) await s.d.deliver(sub(i), msg);
  s.pass(-HOUR);
  expect(await s.d.deliver(sub(900), msg)).toBe('limited');
  s.pass(-1000 * HOUR);
  expect(await s.d.deliver(sub(900), msg)).toBe('delivered');
});

test.each([['no answer', { get: async () => { throw new Error('x'); }, eval: async () => 1 }], ['an unreadable record', { get: async () => '{', eval: async () => 1 }],
  ['a save that never succeeds', { get: async () => null, eval: async () => 0 }]])('%s from the counter: nothing is sent, and it is only temporary', async (_n, redis) => {
  const fetchImpl = jest.fn();
  const d = createDeliverer({ fetchImpl: fetchImpl as any, ntfyLimiter: createNtfyLimiter(() => redis as LimitRedis) });
  expect(await d.deliver(sub(1), msg)).toBe('deferred');
  expect(fetchImpl).not.toHaveBeenCalled();
});

test.each([
  ['https://ntfy.sh', true], ['https://NTFY.SH/', true], ['https://ntfy.sh.', true], ['https://ntfy.sh:443/x', true], ['https://ntfy.sh:8443', true], ['https://www.ntfy.sh', true], ['https://ntfy%2Esh', true],
  ['https://ntfy.example.org', false], ['https://myntfy.sh', false], ['https://ntfy.sh.example.org', false],
])('%s is the public server: %s', async (server, limited) => {
  expect(isPublicNtfy(server)).toBe(limited);
  process.env.PAYOUT_NOTIFY_NTFY_SERVER = server;
  const s = setup();
  for (let i = 0; i < 5; i++) await s.d.deliver(sub(1), msg);
  expect(await s.d.deliver(sub(1), msg)).toBe(limited ? 'limited' : 'delivered');
});

test('browser push is not counted', async () => {
  const take = jest.fn();
  const d = createDeliverer({ ntfyLimiter: { take }, config: () => ({ webPush: { publicKey: 'p', privateKey: 'k', subject: 'https://example.org' }, ntfyServer: 'https://ntfy.sh' }), sendWebPush: async () => ({ statusCode: 201 }) });
  expect(await d.deliver({ ...sub(1), channel: 'webpush', target: 'https://fcm.googleapis.com/fcm/send/example', p256dh: 'a', auth: 'b' }, msg)).toBe('delivered');
  expect(take).not.toHaveBeenCalled();
});

test('area warnings: their own server is never limited, and the public one is never used', async () => {
  const take = jest.fn();
  const fetchImpl = jest.fn(async (..._a: any[]) => ({ status: 200 }));
  const target = { channel: 'ntfy' as const, target: 'example-topic-000001', p256dh: null, auth: null };
  const sender = (server: string) => createDeliverer({ fetchImpl, ntfyLimiter: { take }, config: () => areaWarningChannels({ AREA_WARNINGS_NTFY_ENABLED: 'true', AREA_WARNINGS_NTFY_SERVER: server }) });
  for (let i = 0; i < NTFY_DAILY_MAX + 5; i++) expect(await sender('https://ntfy.example.org').deliver(target, msg)).toBe('delivered');
  for (const server of ['https://ntfy.sh', 'https://ntfy.sh./', 'https://ntfy.sh../']) expect(await sender(server).deliver(target, msg)).toBe('failed');
  expect(fetchImpl).toHaveBeenCalledTimes(NTFY_DAILY_MAX + 5);
  expect(take).not.toHaveBeenCalled();
});

test('a sender without a wallet is counted by its topic', async () => {
  const s = setup();
  const target = { channel: 'ntfy' as const, target: 'example-topic-000001', p256dh: null, auth: null };
  for (let i = 0; i < NTFY_DAILY_PER_WALLET; i++) expect(await s.d.deliver(target, msg)).toBe('delivered');
  expect(await s.d.deliver(target, msg)).toBe('limited');
  expect(await s.d.deliver({ ...target, target: 'example-topic-000002' }, msg)).toBe('delivered');
});

test('a payout over the limit writes nothing against the person', async () => {
  const query = jest.fn(async () => ({ rows: [] }));
  const pool = { connect: async () => ({ query, release: () => {} }) };
  expect(await deliverAll(pool as any, { deliver: async () => 'limited' }, [sub(1), sub(2)], msg)).toBe(0);
  expect(query).not.toHaveBeenCalled();
});

describe('the test button', () => {
  const ID = '00000000-0000-4000-8000-000000000001';
  const press = async (outcome: 'delivered' | 'limited' | 'deferred') => {
    process.env.PAYOUT_NOTIFY_ENABLED = 'true';
    process.env.JWT_SECRET = 'synthetic-jwt-secret-for-notification-tests-0123456789';
    const query = jest.fn(async (sql: string) => ({ rows: sql.startsWith('SELECT') ? [{ ...sub(1), id: ID, target_hash: 'h' }] : [] }));
    const deliver = jest.fn(async (..._a: any[]) => outcome);
    const app = express();
    app.use('/n', createPayoutNotificationRouter({ pool: { connect: async () => ({ query, release: () => {} }) } as any, deliverer: { deliver }, rateLimit: null }));
    const token = jwt.sign({ sub: addr(1), type: 'access' }, process.env.JWT_SECRET, { algorithm: 'HS256', issuer: 'wrfcoin-platform', audience: 'wrfcoin-api', expiresIn: '5m' });
    const r = await request(app).post(`/n/subscriptions/${ID}/test`).set('Authorization', `Bearer ${token}`);
    return { r, deliver, writes: query.mock.calls.filter(([sql]) => !String(sql).startsWith('SELECT')) };
  };
  it('counts as a test and says when the daily limit is reached', async () => {
    const { r, deliver, writes } = await press('limited');
    expect([r.status, r.body.error]).toEqual([429, { code: 'NTFY_DAILY_LIMIT', message: 'The daily limit for ntfy messages is reached. Please try again tomorrow.' }]);
    expect(deliver.mock.calls[0][2]).toBe('test');
    expect(writes).toEqual([]);
  });
  it('is unchanged otherwise', async () => {
    expect((await press('delivered')).r.body).toEqual({ success: true, delivered: true });
    expect((await press('deferred')).r.body).toEqual({ success: true, delivered: false });
  });
});

// The compare-and-save script against a real Redis: set NTFY_LIMIT_TEST_REDIS_URL to a throwaway server.
const redisUrl = process.env.NTFY_LIMIT_TEST_REDIS_URL;
(redisUrl ? test : test.skip)('real Redis: forty at once from separate connections pass the wallet limit exactly', async () => {
  const { default: Redis } = await import('ioredis');
  const clients = Array.from({ length: 4 }, () => new (Redis as any)(redisUrl));
  try {
    await clients[0].flushdb();
    const limiters = clients.map(c => createNtfyLimiter(() => c));
    const got = await Promise.all(Array.from({ length: 40 }, (_, i) => limiters[i % 4].take(addr(1), 'payout')));
    expect(got.filter(g => g === 'ok')).toHaveLength(NTFY_DAILY_PER_WALLET);
    const [key] = await clients[0].keys('*');
    expect(await clients[0].ttl(key)).toBe(-1);
    expect(JSON.parse(await clients[0].get(key))).toHaveLength(NTFY_DAILY_PER_WALLET);
  } finally { for (const c of clients) c.disconnect(); }
});
