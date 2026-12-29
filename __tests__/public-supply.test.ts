/**
 * Public supply reads for listing sites (CoinMarketCap / CoinGecko Annex C):
 *   GET /api/public/supply/total        -> bare JSON number in whole WRF
 *   GET /api/public/supply/circulating  -> bare JSON number in whole WRF
 *
 * Computed from chain state (/network/info supply_base_units.in_existence on mainnet/core4#292+,
 * /transactions/stake/metrics spendable for circulating and as fallback on chain 888 when
 * supply_base_units is omitted; never the backend DB). Default OFF, 30/min per IP (shared Redis
 * limiter), 30 s single-flight cache shared by both paths, no query parameters, upstream failures
 * are 502/503/504 (never a fabricated 0).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { formatBaseUnitsAsWrf } from '../server/routes/public-supply-routes';

function redisFake() {
  const sets = new Map<string, Array<{ score: number; member: string }>>();
  return {
    status: 'ready', on: jest.fn(), connect: jest.fn(async () => undefined), quit: jest.fn(async () => 'OK'), disconnect: jest.fn(),
    ttl: jest.fn(async () => -2), exists: jest.fn(async () => 0), incr: jest.fn(async () => 1), expire: jest.fn(async () => 1),
    setex: jest.fn(async () => 'OK'), del: jest.fn(async () => 1),
    pipeline: () => {
      const ops: Array<() => unknown> = [];
      const p: any = {
        zremrangebyscore: (k: string, min: number, max: number) => { ops.push(() => { sets.set(k, (sets.get(k) || []).filter((e) => e.score < min || e.score > max)); return 0; }); return p; },
        zadd: (k: string, score: number, member: string) => { ops.push(() => { sets.set(k, [...(sets.get(k) || []), { score, member }]); return 1; }); return p; },
        zcard: (k: string) => { ops.push(() => (sets.get(k) || []).length); return p; },
        expire: () => { ops.push(() => 1); return p; },
        exec: async () => ops.map((op) => [null, op()]),
      };
      return p;
    },
  };
}
jest.mock('ioredis', () => jest.fn().mockImplementation(() => (global as any).__supplyRedis));

type Seen = { path: string; headers: http.IncomingHttpHeaders };
type Reply = { status: number; json: unknown };
const READER = 'reader-token-for-public-supply-test';

const okMetrics = (over: Record<string, unknown> = {}): Reply => ({
  status: 200,
  json: {
    account_count: 14,
    total_stake_required: '250000000000',
    total_stake_locked: '250000000000',       // 2,500 WRF locked (bonds/escrow/stake/forfeiture)
    total_spendable_balance: '1234567800000', // 12,345.678 WRF circulating
    total_earned_balance: '1484567800000',
    network_stake_maturity_percent: 100.0,
    ...over,
  },
});

const GENESIS = 'ab'.repeat(32);
const okMainnetInfo = (over: Record<string, unknown> = {}): Reply => ({
  status: 200,
  json: {
    network_id: 'mainnet',
    chain_id: '111',
    genesis_hash: '0x' + GENESIS,
    chain_height: 42,
    supply_base_units: {
      total_minted: '1600000000000',
      total_burned: '15432200000',
      // 15,845.678 WRF in existence = 12,345.678 spendable + 2,500 locked + 1,000 in proposal/paymaster/treasury/shielded
      in_existence: '1584567800000',
      reissuable_reserve: '15432200000',
      never_issued: '2098400000000000',
      node_reserves: '0',
    },
    ...over,
  },
});

const okTestnet888Info = (over: Record<string, unknown> = {}): Reply => ({
  status: 200,
  json: {
    network_id: 'testnet',
    chain_id: '888',
    genesis_hash: GENESIS,
    chain_height: 55_000,
    ...over,
  },
});

describe('formatBaseUnitsAsWrf', () => {
  it.each([
    [0n, '0'],
    [1n, '0.00000001'],
    [10n, '0.0000001'],
    [100_000_000n, '1'],
    [1_234_567_800_000n, '12345.678'],
    [1_484_567_800_000n, '14845.678'],
    [2_100_000_000_000_000n, '21000000'],
    [2_099_999_999_999_999n, '20999999.99999999'],
  ])('formats %s base units exactly as %s WRF', (units, expected) => {
    expect(formatBaseUnitsAsWrf(units)).toBe(expected);
  });

  it('rejects negative values', () => {
    expect(() => formatBaseUnitsAsWrf(-1n)).toThrow(RangeError);
  });
});

describe('GET /api/public/supply/{total,circulating}', () => {
  const envKeys = ['WRFCOIN_CHAIN_ID', 'WRFCOIN_NETWORK_ID', 'WRFCOIN_GENESIS_HASH', 'CORE4_API_URL', 'WRFCOIN_READER_TOKEN', 'PUBLIC_SUPPLY_READ_ENABLED', 'TRUSTED_PROXIES', 'DISABLE_FILE_LOG_TRANSPORTS'];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  let seen: Seen[] = [];
  let metricsReply: Reply = okMetrics();
  let infoReply: Reply = okMainnetInfo();
  let metricsHandler: (() => Reply) | null = null;
  let infoHandler: (() => Reply) | null = null;
  let upstream: http.Server;
  let clock = 1_000_000;

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      seen.push({ path: req.url ?? '', headers: req.headers });
      const reply =
        req.url === '/network/info'
          ? (infoHandler ? infoHandler() : infoReply)
          : (metricsHandler ? metricsHandler() : metricsReply);
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.json));
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  });
  afterAll(async () => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await new Promise<void>((r) => upstream.close(() => r()));
  });
  beforeEach(() => {
    jest.resetModules();
    (global as any).__supplyRedis = redisFake();
    Object.assign(process.env, {
      CORE4_API_URL: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      WRFCOIN_READER_TOKEN: READER,
      PUBLIC_SUPPLY_READ_ENABLED: 'true',
      WRFCOIN_CHAIN_ID: '111',
      WRFCOIN_NETWORK_ID: 'mainnet',
      WRFCOIN_GENESIS_HASH: GENESIS,
      TRUSTED_PROXIES: '127.0.0.1,::1',
      DISABLE_FILE_LOG_TRANSPORTS: 'true',
    });
    seen = [];
    metricsReply = okMetrics();
    infoReply = okMainnetInfo();
    metricsHandler = null;
    infoHandler = null;
    clock = 1_000_000;
  });
  afterEach(() => { delete (global as any).__supplyRedis; });

  function makeApp(deps: Record<string, unknown> = {}) {
    const { createPublicSupplyRouter } = require('../server/routes/public-supply-routes');
    const app = express();
    app.use('/api/public/supply', createPublicSupplyRouter({ now: () => clock, ...deps }));
    return app;
  }

  it('on mainnet reads /total from supply_base_units.in_existence (capturing proposal/advisory/paymaster/treasury/shielded) and /circulating from total_spendable_balance', async () => {
    const app = makeApp();
    const total = await request(app)
      .get('/api/public/supply/total')
      .set('Authorization', 'Bearer caller-token-must-not-travel')
      .set('x-request-id', 'caller-request-id');

    expect(total.status).toBe(200);
    expect(total.headers['content-type']).toMatch(/^application\/json/);
    expect(total.headers['cache-control']).toBe('public, max-age=30');
    // 15,845.678 WRF includes the 1,000 WRF held in proposal/paymaster/treasury/shielded pools beyond spendable + locked.
    expect(total.text).toBe('15845.678');
    expect(JSON.parse(total.text)).toBe(15845.678);

    // Circulating hits the same shared 30 s snapshot (no extra upstream calls) and excludes locked + pool deposits.
    const circ = await request(app).get('/api/public/supply/circulating');
    expect(circ.status).toBe(200);
    expect(circ.headers['content-type']).toMatch(/^application\/json/);
    expect(circ.headers['cache-control']).toBe('public, max-age=30');
    expect(circ.text).toBe('12345.678');
    expect(JSON.parse(circ.text)).toBe(12345.678);

    expect(seen.map((s) => s.path).sort()).toEqual(['/network/info', '/transactions/stake/metrics']);
    for (const s of seen) {
      expect(s.headers.authorization).toBe(`Bearer ${READER}`);
      expect(s.headers['x-request-id']).toBeUndefined();
    }
    expect(total.text).not.toContain(READER);
  });

  it('on chain 888 (testnet without supply_base_units) falls back to total_spendable_balance + total_stake_locked for /total', async () => {
    process.env.WRFCOIN_CHAIN_ID = '888';
    process.env.WRFCOIN_NETWORK_ID = 'testnet';
    infoReply = okTestnet888Info();
    const app = makeApp();
    const total = await request(app).get('/api/public/supply/total');
    const circ = await request(app).get('/api/public/supply/circulating');
    expect(total.status).toBe(200);
    expect(total.text).toBe('14845.678');
    expect(circ.status).toBe(200);
    expect(circ.text).toBe('12345.678');
  });

  it('serves both unpinned 888 readings and rechecks when a pin appears', async () => {
    process.env.WRFCOIN_CHAIN_ID = '888';
    process.env.WRFCOIN_NETWORK_ID = 'testnet';
    delete process.env.WRFCOIN_GENESIS_HASH;
    infoReply = okTestnet888Info({ genesis_hash: undefined });
    const app = makeApp();
    expect((await request(app).get('/api/public/supply/total').expect(200)).text).toBe('14845.678');
    expect((await request(app).get('/api/public/supply/circulating').expect(200)).text).toBe('12345.678');
    process.env.WRFCOIN_GENESIS_HASH = GENESIS;
    await request(app).get('/api/public/supply/total').expect(502);
  });

  it.each([{ chain_id: '111' }, { network_id: 'mainnet' }, { chain_id: 888 }, { network_id: undefined }])(
    'rejects mismatched unpinned node identity %j', async change => {
      process.env.WRFCOIN_CHAIN_ID = '888';
      process.env.WRFCOIN_NETWORK_ID = 'testnet';
      delete process.env.WRFCOIN_GENESIS_HASH;
      infoReply = okTestnet888Info(change);
      const app = makeApp();
      for (const path of ['total', 'circulating']) await request(app).get('/api/public/supply/' + path).expect(502);
    },
  );

  it.each([
    ['111', 'mainnet', undefined], ['777', 'testnet', undefined], ['888', 'mainnet', undefined],
    ['888', 'testnet', ''], ['888', 'testnet', 'bad'], ['888', 'testnet', '0'.repeat(64)],
  ] as const)('refuses invalid supply configuration %s/%s/%s', async (chain, network, hash) => {
    process.env.WRFCOIN_CHAIN_ID = chain;
    process.env.WRFCOIN_NETWORK_ID = network;
    if (hash === undefined) delete process.env.WRFCOIN_GENESIS_HASH;
    else process.env.WRFCOIN_GENESIS_HASH = hash;
    const app = makeApp();
    for (const path of ['total', 'circulating']) await request(app).get('/api/public/supply/' + path).expect(503);
    expect(seen).toHaveLength(0);
  });

  it('on mainnet fails closed with 502 if supply_base_units is missing rather than under-reporting', async () => {
    infoReply = { status: 200, json: { network_id: 'mainnet', chain_id: '111', genesis_hash: GENESIS, chain_height: 5 } };
    const r = await request(makeApp()).get('/api/public/supply/total');
    expect(r.status).toBe(502);
    expect(r.body.error.code).toBe('UPSTREAM_ERROR');
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('treats chain_id as an opaque string (leading-zero string-safety check)', async () => {
    process.env.WRFCOIN_CHAIN_ID = '007';
    process.env.WRFCOIN_NETWORK_ID = 'testnet';
    infoReply = okTestnet888Info({ chain_id: '007', network_id: 'testnet' });
    const app = makeApp();
    const total = await request(app).get('/api/public/supply/total');
    expect(total.status).toBe(200);
    expect(total.text).toBe('14845.678');
  });

  it.each([
    ['Testnet with no journal', okTestnet888Info()],
    ['Testnet with journal', okMainnetInfo({ chain_id: '888', network_id: 'testnet' })],
    ['numeric 111', okMainnetInfo({ chain_id: 111 })],
    ['absent network', okMainnetInfo({ network_id: undefined })],
    ['conflicting pair', okMainnetInfo({ network_id: 'testnet' })],
    ['other genesis', okMainnetInfo({ genesis_hash: 'cd'.repeat(32) })],
    ['missing genesis', okMainnetInfo({ genesis_hash: undefined })],
    ['unready genesis', okMainnetInfo({ genesis_hash: 'unknown' })],
    ['upstream error envelope with data', { status: 200, json: { ok: false, data: okMainnetInfo().json } }],
  ] as const)('withholds both readings for %s', async (_label, info) => {
    infoReply = info;
    const app = makeApp();
    for (const path of ['total', 'circulating']) {
      const r = await request(app).get('/api/public/supply/' + path);
      expect(r.status).toBe(502);
      expect(r.headers['cache-control']).toBe('no-store');
    }
  });

  it.each([
    { WRFCOIN_GENESIS_HASH: '' }, { WRFCOIN_GENESIS_HASH: '0'.repeat(64) },
    { WRFCOIN_CHAIN_ID: '' }, { WRFCOIN_NETWORK_ID: '' },
    { WRFCOIN_CHAIN_ID: '888', WRFCOIN_NETWORK_ID: 'mainnet' },
    { WRFCOIN_CHAIN_ID: '111', WRFCOIN_NETWORK_ID: 'testnet' },
  ])('requires explicit consistent pins before serving cached supply %j', async (change) => {
    const app = makeApp();
    expect((await request(app).get('/api/public/supply/total')).status).toBe(200);
    Object.assign(process.env, change);
    const result = await request(app).get('/api/public/supply/circulating');
    expect(result.status).toBe(503);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(seen).toHaveLength(2);
  });

  it('does not reuse the snapshot across a valid genesis change or network switch', async () => {
    const app = makeApp();
    expect((await request(app).get('/api/public/supply/total')).status).toBe(200);
    process.env.WRFCOIN_GENESIS_HASH = 'cd'.repeat(32);
    expect((await request(app).get('/api/public/supply/total')).status).toBe(502);
    process.env.WRFCOIN_GENESIS_HASH = '0x' + GENESIS;
    process.env.WRFCOIN_CHAIN_ID = '888';
    process.env.WRFCOIN_NETWORK_ID = 'testnet';
    infoReply = okTestnet888Info();
    const result = await request(app).get('/api/public/supply/total');
    expect(result.text).toBe('14845.678');
    expect(seen).toHaveLength(6);
  });

  it('returns exact 0 at genesis (all accounts and in_existence zero) without envelope', async () => {
    metricsReply = okMetrics({ total_spendable_balance: '0', total_stake_locked: '0' });
    infoReply = okMainnetInfo({
      supply_base_units: {
        total_minted: '0', total_burned: '0', in_existence: '0',
        reissuable_reserve: '0', never_issued: '2100000000000000', node_reserves: '0',
      },
    });
    const app = makeApp();
    const t = await request(app).get('/api/public/supply/total');
    const c = await request(app).get('/api/public/supply/circulating');
    expect(t.status).toBe(200);
    expect(t.text).toBe('0');
    expect(c.status).toBe(200);
    expect(c.text).toBe('0');
  });

  it('handles wrapped { ok: true, data } responses and large 21M-WRF base-unit totals without float loss', async () => {
    metricsReply = {
      status: 200,
      json: {
        ok: true,
        data: {
          total_spendable_balance: '2099999999999999', // 20,999,999.99999999 WRF
          total_stake_locked: '0',
        },
      },
    };
    infoReply = {
      status: 200,
      json: {
        ok: true,
        data: {
          network_id: 'mainnet',
          chain_id: '111',
          genesis_hash: GENESIS,
          supply_base_units: {
            in_existence: '2100000000000000', // 21,000,000 WRF (1 base unit in deposit pool)
          },
        },
      },
    };
    const app = makeApp();
    const total = await request(app).get('/api/public/supply/total');
    const circ = await request(app).get('/api/public/supply/circulating');
    expect(total.status).toBe(200);
    expect(total.text).toBe('21000000');
    expect(circ.status).toBe(200);
    expect(circ.text).toBe('20999999.99999999');
  });

  it('retries once if a block arrives between /network/info and /transactions/stake/metrics causing total < circulating', async () => {
    let calls = 0;
    infoHandler = () => {
      calls += 1;
      return okMainnetInfo({
        supply_base_units: {
          // First call sees older height (below spendable); second call sees consistent height.
          in_existence: calls === 1 ? '1000000000000' : '1584567800000',
        },
      });
    };
    const app = makeApp();
    const total = await request(app).get('/api/public/supply/total');
    expect(total.status).toBe(200);
    expect(total.text).toBe('15845.678');
    expect(calls).toBe(2);
  });

  it('fails closed with 502 if total remains below circulating after retry', async () => {
    infoReply = okMainnetInfo({
      supply_base_units: { in_existence: '1000000000000' },
    });
    const r = await request(makeApp()).get('/api/public/supply/total');
    expect(r.status).toBe(502);
    expect(r.body.error.code).toBe('UPSTREAM_ERROR');
  });

  it('shares a single-flight fetch across concurrent callers and refreshes after the 30 s TTL', async () => {
    const app = makeApp();
    const [a, b, c] = await Promise.all([
      request(app).get('/api/public/supply/total'),
      request(app).get('/api/public/supply/circulating'),
      request(app).get('/api/public/supply/total'),
    ]);
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    expect(seen).toHaveLength(2); // 1 /transactions/stake/metrics + 1 /network/info

    clock += 29_999;
    expect((await request(app).get('/api/public/supply/total')).status).toBe(200);
    expect(seen).toHaveLength(2);

    clock += 1;
    metricsReply = okMetrics({ total_spendable_balance: '2000000000000', total_stake_locked: '500000000000' });
    infoReply = okMainnetInfo({ supply_base_units: { in_existence: '2600000000000' } });
    const refreshed = await request(app).get('/api/public/supply/total');
    expect(refreshed.status).toBe(200);
    expect(refreshed.text).toBe('26000');
    expect(seen).toHaveLength(4);
  });

  it('is 404 when PUBLIC_SUPPLY_READ_ENABLED is off (default), before limiter or node', async () => {
    delete process.env.PUBLIC_SUPPLY_READ_ENABLED;
    const rateLimit = jest.fn((_req: unknown, _res: unknown, next: () => void) => next());
    const app = makeApp({ rateLimit });
    for (const p of ['/api/public/supply/total', '/api/public/supply/circulating']) {
      const r = await request(app).get(p);
      expect(r.status).toBe(404);
      expect(r.headers['cache-control']).toBe('no-store');
    }
    expect(rateLimit).not.toHaveBeenCalled();
    expect(seen).toHaveLength(0);
  });

  it.each([
    '/api/public/supply/total?format=json',
    '/api/public/supply/circulating?x=1',
    '/api/public/supply/total?foo',
  ])('rejects non-empty query string (%s) with 400 before hitting the node', async (url) => {
    const r = await request(makeApp()).get(url);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(seen).toHaveLength(0);
  });

  it('returns 503 when WRFCOIN_READER_TOKEN is missing, without calling the node', async () => {
    delete process.env.WRFCOIN_READER_TOKEN;
    const r = await request(makeApp()).get('/api/public/supply/total');
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('CORE4_READER_CREDENTIAL_UNCONFIGURED');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(seen).toHaveLength(0);
  });

  it.each([
    ['HTTP 500 from stake/metrics', () => { metricsReply = { status: 500, json: { ok: false } }; }],
    ['HTTP 500 from /network/info', () => { infoReply = { status: 500, json: { ok: false } }; }],
    ['missing total_spendable_balance', () => { metricsReply = okMetrics({ total_spendable_balance: undefined }); }],
    ['missing total_stake_locked', () => { metricsReply = okMetrics({ total_stake_locked: undefined }); }],
    ['numeric float instead of decimal string', () => { metricsReply = okMetrics({ total_spendable_balance: 12345 }); }],
    ['negative decimal string', () => { metricsReply = okMetrics({ total_spendable_balance: '-100' }); }],
    ['leading zero string', () => { metricsReply = okMetrics({ total_stake_locked: '0100' }); }],
    ['non-object metrics payload', () => { metricsReply = { status: 200, json: 'not-an-object' }; }],
    ['malformed supply_base_units (non-object)', () => { infoReply = okMainnetInfo({ supply_base_units: 'bad' }); }],
    ['malformed supply_base_units.in_existence (number)', () => { infoReply = okMainnetInfo({ supply_base_units: { in_existence: 100 } }); }],
    ['missing supply_base_units.in_existence', () => { infoReply = okMainnetInfo({ supply_base_units: { total_minted: '100' } }); }],
  ])('fails closed with 502 on bad upstream (%s) and never fabricates 0', async (_label, arrange) => {
    arrange();
    const app = makeApp();
    const r = await request(app).get('/api/public/supply/circulating');
    expect(r.status).toBe(502);
    expect(r.body.error.code).toBe('UPSTREAM_ERROR');
    expect(r.headers['cache-control']).toBe('no-store');
    // Failure is cached for 5 s so a broken node is not hammered.
    const countAfterFirst = seen.length;
    const r2 = await request(app).get('/api/public/supply/total');
    expect(r2.status).toBe(502);
    expect(seen).toHaveLength(countAfterFirst);
    clock += 5_000;
    metricsReply = okMetrics();
    infoReply = okMainnetInfo();
    const r3 = await request(app).get('/api/public/supply/total');
    expect(r3.status).toBe(200);
    expect(r3.text).toBe('15845.678');
    expect(seen).toHaveLength(countAfterFirst + 2);
  });

  it('returns 504 on upstream timeout', async () => {
    const app = makeApp({
      fetchCore4Json: async () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      },
    });
    const r = await request(app).get('/api/public/supply/total');
    expect(r.status).toBe(504);
    expect(r.body.error.code).toBe('UPSTREAM_TIMEOUT');
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('enforces the shared 30/min per-IP rate limit across /total and /circulating', async () => {
    const app = makeApp();
    for (let i = 0; i < 30; i += 1) {
      const path = i % 2 === 0 ? '/api/public/supply/total' : '/api/public/supply/circulating';
      const r = await request(app).get(path).set('X-Forwarded-For', '198.51.100.7');
      expect(r.status).toBe(200);
    }
    const blocked = await request(app).get('/api/public/supply/total').set('X-Forwarded-For', '198.51.100.7');
    expect(blocked.status).toBe(429);
    const other = await request(app).get('/api/public/supply/circulating').set('X-Forwarded-For', '198.51.100.8');
    expect(other.status).toBe(200);
    expect(seen).toHaveLength(2);
  });

  it('keeps an untrusted peer in its own bucket however it spoofs X-Forwarded-For', async () => {
    process.env.TRUSTED_PROXIES = '10.9.9.9';
    const app = makeApp();
    for (let i = 0; i < 30; i += 1) {
      const r = await request(app).get('/api/public/supply/total').set('X-Forwarded-For', `203.0.113.${i + 1}`);
      expect(r.status).toBe(200);
    }
    const spoofed = await request(app).get('/api/public/supply/circulating').set('X-Forwarded-For', '192.0.2.77');
    expect(spoofed.status).toBe(429);
  });

  it('returns 502 when the chain node is unreachable', async () => {
    process.env.CORE4_API_URL = 'http://127.0.0.1:1';
    const r = await request(makeApp()).get('/api/public/supply/total');
    expect(r.status).toBe(502);
    expect(r.body.error.code).toBe('UPSTREAM_ERROR');
  });

  it('fails closed with 503 if the rate limiter cannot initialize', async () => {
    jest.doMock('../shared/middleware/rate-limit-redis.js', () => {
      throw new Error('redis middleware unavailable');
    });
    const app = makeApp();
    const r = await request(app).get('/api/public/supply/total');
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('RATE_LIMIT_UNAVAILABLE');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(seen).toHaveLength(0);
    jest.dontMock('../shared/middleware/rate-limit-redis.js');
  });

  it('serves /max as bare JSON number 21000000 without calling the node, honoring flag, query lock and rate limit', async () => {
    const app = makeApp();
    const r = await request(app).get('/api/public/supply/max');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/^application\/json/);
    expect(r.headers['cache-control']).toBe('public, max-age=3600');
    expect(r.text).toBe('21000000');
    expect(JSON.parse(r.text)).toBe(21_000_000);
    expect(seen).toHaveLength(0);

    const withQuery = await request(app).get('/api/public/supply/max?x=1');
    expect(withQuery.status).toBe(400);

    delete process.env.PUBLIC_SUPPLY_READ_ENABLED;
    const off = await request(app).get('/api/public/supply/max');
    expect(off.status).toBe(404);
  });
});
