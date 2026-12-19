/**
 * backend#1288: the submit path sends the QUANTIZED payload (prepare and submit agree on
 * the commit id), logs core4's rejection code/message safely, and answers a core4 replay
 * rejection with a terminal 409 COMMIT_ALREADY_SUBMITTED instead of a retryable 502.
 */
import express from 'express';
import request from 'supertest';
import { FakeStore } from './helpers/mobile-station-fake-store';

const mockStore = new FakeStore();
function fakeAuth(req: any, res: any, next: any) {
  const wallet = req.headers['x-test-wallet'];
  if (!wallet) return res.status(401).json({ error: 'Bearer Token Required' });
  req.user = { address: wallet, walletAddress: wallet, id: 'u' };
  return next();
}
jest.mock('../server/middleware/auth-middleware.js', () => ({ authenticateToken: fakeAuth }));
jest.mock('../server/middleware/authMiddleware', () => ({ requireAuth: fakeAuth }));
jest.mock('../server/db', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
jest.mock('../server/services/mobile-station-registration-service', () => {
  const actual = jest.requireActual('../server/services/mobile-station-registration-service');
  return { ...actual, PgMobileStationStore: class { constructor() { return mockStore; } } };
});
jest.mock('../database/connection.js', () => ({
  executeQuery: jest.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM mobile_station_registrations')) {
      const [stationId, owner] = params as string[];
      const row = [...mockStore.registrations.values()].find(
        (r) => r.stationId === stationId && r.ownerAddress === owner
      );
      return { rows: row ? [{ collect_pubkey: row.collectPubkey, status: row.status }] : [] };
    }
    const row = mockStore.stations.get(String(params[0]));
    return { rows: row ? [{ owner_address: row.owner }] : [] };
  }),
}));
const mockFetchCore4Json = jest.fn();
jest.mock('../shared/core4-route-client.js', () => ({
  fetchCore4Json: (...args: unknown[]) => mockFetchCore4Json(...args),
  extractCore4Data: (p: any) => p?.data ?? p,
  forwardCore4Headers: jest.fn(() => ({})),
}));

/* eslint-disable @typescript-eslint/no-var-requires */
const weatherRoutes = require('../server/routes/weather-routes');
import oracleSubmitRoutes from '../server/routes/oracle-submit-routes';
import { computeCommitId } from '../shared/commit-reveal-hash';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/weather', weatherRoutes.default ?? weatherRoutes);
  app.use('/api/oracle', oracleSubmitRoutes);
  return app;
}
beforeEach(() => {
  mockStore.nonces.clear();
  mockStore.registrations.clear();
  mockStore.stations.clear();
  mockFetchCore4Json.mockReset();
  mockFetchCore4Json.mockImplementation(async (path: string) => ({
    ok: true,
    status: 200,
    payload: { data: path.includes('/status') ? { status: 'revealed_pending_attestation' } : { tx_id: 'tx-1' } },
  }));
  process.env.WRFCOIN_CONTRIBUTOR_TOKEN = 'test-contributor';
  process.env.WRFCOIN_READER_TOKEN = 'test-reader';
});

const OWNER = '0xabc0000000000000000000000000000000000001';
const STATION = 'pws-quant-1';
const submit = (app: express.Express, body: object) =>
  request(app).post('/api/oracle/submit-data').set('x-test-wallet', OWNER).send(body);
const prepare = (app: express.Express, body: object) =>
  request(app).post('/api/oracle/submit-data/prepare').set('x-test-wallet', OWNER).send(body);
const longReading = () => ({
  dataType: 'pressure',
  location: { stationId: STATION, lat: 10.0, lon: 20.0 },
  value: 1008.2767333984375,
  timestamp: '2026-05-29T12:00:00.000Z',
  source: 'mobile',
  nonce: 'n-quant',
});
beforeEach(() => {
  mockStore.stations.set(STATION, { owner: OWNER });
});

describe('quantized payload on the submit path', () => {
  it('prepare and submit use the same quantized commit id, and the reveal carries the quantized object', async () => {
    const app = buildApp();
    const prep = await prepare(app, longReading());
    expect(prep.status).toBe(200);
    const sub = await submit(app, longReading());
    expect(sub.status).toBe(200);
    const reveal = mockFetchCore4Json.mock.calls.find((c) => c[0] === '/transactions/contribution/reveal')![1].body;
    const commit = mockFetchCore4Json.mock.calls.find((c) => c[0] === '/transactions/contribution/commit')![1].body;
    expect(reveal.payload.pressure_hpa).toBe(1008.28);
    for (const v of Object.values(reveal.payload)) expect(Math.round((v as number) * 100) / 100).toBe(v);
    expect(commit.commit_hash).toBe(prep.body.commitId);
    expect(reveal.commit_hash).toBe(prep.body.commitId);
    expect(prep.body.commitId).toBe(
      computeCommitId({ data: reveal.payload, nonce: 'n-quant', stationId: STATION, timestamp: reveal.timestamp })
    );
  });
});

describe('core4 rejection attribution', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    const { blockchainLogger } = require('../server/utils/logger');
    warn = jest.spyOn(blockchainLogger, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  const reject = (path: string, status: number, payload: unknown) =>
    mockFetchCore4Json.mockImplementation(async (p: string) =>
      p === path
        ? { ok: false, status, payload }
        : { ok: true, status: 200, payload: { data: { tx_id: 't' } } }
    );

  it('a reveal 422 logs core4 code/message and station id, never coordinates or addresses', async () => {
    reject('/transactions/contribution/reveal', 422, {
      success: false,
      error: { code: 'REVEAL_MISMATCH', message: `Reveal payload does not match commit_hash for ${OWNER}0000000000 at 10.5` },
    });
    const res = await submit(buildApp(), longReading());
    expect(res.status).toBe(502);
    const call = warn.mock.calls.find((c) => String(c[0]).includes('reveal rejected'))!;
    expect(call[1]).toMatchObject({ stationId: STATION, status: 422, code: 'REVEAL_MISMATCH' });
    expect(call[1].message).toMatch(/does not match commit_hash/);
    const logged = JSON.stringify(call);
    expect(logged).not.toContain(OWNER);
    expect(logged).not.toContain('10.5');
  });

  it.each([
    'latitude=.1234567', 'latitude=1234567e-7', 'lat -12.5 lon +3.25E+2', 'at 0.1234567,-0.7654321', 'lat=12345678',
  ])('coordinate spellings (%s) are scrubbed at BOTH rejection sites', async (spelling) => {
    for (const path of ['/transactions/contribution/commit', '/transactions/contribution/reveal']) {
      warn.mockClear();
      reject(path, path.endsWith('commit') ? 422 : 422, { error: { code: 'BAD', message: `rejected ${spelling} here` } });
      await submit(buildApp(), longReading());
      const call = warn.mock.calls.find((c) => /rejected/.test(String(c[0])) && c[1]?.code === 'BAD')!;
      expect(call[1].code).toBe('BAD');
      expect(call[1].message).toMatch(/^rejected .* here$/);
      expect(String(call[1].message)).not.toMatch(/\d{3,}|\.\d|\d\.|[eE][-+]?\d/);
      expect(call[1].message.length).toBeLessThanOrEqual(200);
    }
  });

  it('a plain-string core4 error body is captured too', async () => {
    reject('/transactions/contribution/commit', 400, 'bad commit');
    const res = await submit(buildApp(), longReading());
    expect(res.status).toBe(502);
    expect(warn.mock.calls.find((c) => String(c[0]).includes('commit rejected'))![1]).toMatchObject({ status: 400, message: 'bad commit' });
  });

  const REPLAYS = [
    [{ error: 'Launch protocol replay detected' }],
    [{ success: false, error: { code: 'X', message: 'Launch protocol replay detected: commit seen' } }],
  ];
  const revealSent = () => mockFetchCore4Json.mock.calls.some((c) => c[0] === '/transactions/contribution/reveal');

  it.each(REPLAYS)('a retried commit still sends the reveal an earlier attempt lost', async (payload) => {
    reject('/transactions/contribution/commit', 400, payload);
    const res = await submit(buildApp(), longReading());
    expect(revealSent()).toBe(true);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it.each(REPLAYS)('commit and reveal both already queued is a terminal 409', async (payload) => {
    mockFetchCore4Json.mockImplementation(async (p: string) =>
      p.startsWith('/transactions/contribution/')
        ? { ok: false, status: 400, payload }
        : { ok: true, status: 200, payload: { data: {} } }
    );
    const res = await submit(buildApp(), longReading());
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('COMMIT_ALREADY_SUBMITTED');
  });

  it('a fresh commit whose reveal is already queued is the same terminal 409', async () => {
    reject('/transactions/contribution/reveal', 400, { error: 'Launch protocol replay detected' });
    const res = await submit(buildApp(), longReading());
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('COMMIT_ALREADY_SUBMITTED');
  });

  it('a retried commit whose reveal fails again stays a retryable 502', async () => {
    mockFetchCore4Json.mockImplementation(async (p: string) => {
      if (p.endsWith('/commit')) return { ok: false, status: 400, payload: { error: 'Launch protocol replay detected' } };
      if (p.endsWith('/reveal')) return { ok: false, status: 503, payload: { error: 'mempool full' } };
      return { ok: true, status: 200, payload: { data: {} } };
    });
    const res = await submit(buildApp(), longReading());
    expect(res.status).toBe(502);
  });

  it('other commit failures (and a replay-worded 500) stay 502', async () => {
    reject('/transactions/contribution/commit', 400, { error: 'Invalid signature' });
    expect((await submit(buildApp(), longReading())).status).toBe(502);
    reject('/transactions/contribution/commit', 500, { error: 'Launch protocol replay detected' });
    expect((await submit(buildApp(), longReading())).status).toBe(502);
  });
});

describe('111 pressure worker and chain boundary', () => {
  // Use a separate fixture wallet for this network. Each wallet retains
  // the real bounded 30/step quota across all its retries.
  const mainnetOwner = '0xabc0000000000000000000000000000000000002';
  const submit = (app: express.Express, body: object) =>
    request(app).post('/api/oracle/submit-data').set('x-test-wallet', mainnetOwner).send(body);
  beforeEach(() => { mockStore.stations.set(STATION, {owner: mainnetOwner}); });
  const names = ['WRFCOIN_CHAIN_ID','WRFCOIN_NETWORK_ID','WRFCOIN_GENESIS_HASH',
    'WRFCOIN_PRESSURE_SOCKET','WRFCOIN_PRESSURE_WORKER_PUBKEY'];
  const saved = names.map(k => process.env[k]);
  afterEach(() => names.forEach((k,i) => {
    if (saved[i] === undefined) delete process.env[k];
    else process.env[k] = saved[i];
  }));
  beforeEach(() => {
    Object.assign(process.env, { WRFCOIN_CHAIN_ID:'111', WRFCOIN_NETWORK_ID:'mainnet',
      WRFCOIN_GENESIS_HASH: 'ab'.repeat(32), WRFCOIN_PRESSURE_SOCKET:'/absent/fixture.sock',
      WRFCOIN_PRESSURE_WORKER_PUBKEY:'ab'.repeat(32) });
  });
  const node = { chain_id:'111', network_id:'mainnet', genesis_hash:'0x'+'ab'.repeat(32),
    sync_status:'synced', chain_height: 999, weather_work:{required:true, task:'pressure-profile-v1', work_factor:2000} };

  it.each([node, {...node, sync_status:'syncing'}, {...node, chain_id:'888'}, {...node, genesis_hash:'cd'.repeat(32)}, {...node, weather_work:null}])(
    'withholds commit when the worker or network is unavailable', async (info) => {
      mockFetchCore4Json.mockResolvedValue({ok:true, status:200, payload:{data:info}});
      const r = await submit(buildApp(),longReading());
      expect(r.status).toBe(503);
      const paths = mockFetchCore4Json.mock.calls.map(c => c[0]);
      expect(paths[0]).toBe('/network/info');
      expect(paths.some(p => p.includes('/contribution/'))).toBe(false);
      expect(r.text).not.toContain('fixture.sock');
    });

  it('returns the exact worker receipt carried by the reveal with no caller substitution', async () => {
    const crypto = require('node:crypto');
    const net = require('node:net');
    const os = require('node:os');
    const fs = require('node:fs');
    const profile = require('../shared/pressure-profile.cjs');
    const keys = crypto.generateKeyPairSync('ed25519');
    const pub = keys.publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('hex');
    const dir = fs.mkdtempSync(os.tmpdir() + '/weather-');
    const socket = dir + '/worker';
    process.env.WRFCOIN_PRESSURE_WORKER_PUBKEY = pub;
    process.env.WRFCOIN_PRESSURE_SOCKET = socket;
    const jobs: any[] = [];
    const server = net.createServer({ allowHalfOpen:true }, (conn: any) => {
      let data = '';
      conn.on('data', (b:any) => {data += b;});
      conn.on('end', () => {
        const job = JSON.parse(data);
        jobs.push(job);
        const receipt = { task_id:job.task, worker_id:pub, work_hash:profile.result(job).hash,
          work_factor:job.factor, completed_at:1800000000, nonce:job.commit };
        conn.end(JSON.stringify({...receipt, signature:crypto.sign(null,profile.message(receipt),keys.privateKey).toString('hex')}));
      });
    });
    await new Promise<void>(resolve => server.listen(socket,resolve));
    try {
      let posted = false;
      mockFetchCore4Json.mockImplementation(async (path: string) => {
        if (path === '/network/info') return {ok:true,status:200,payload:node};
        if (path.endsWith('/reveal')) posted = true;
        if (path.startsWith('/addresses/')) return {ok:true,status:200,payload:{earned_balance_total:'999999'}};
        if (posted && path.endsWith('/status')) return {ok:false,status:404,payload:{status:'not_found'}};
        if (path.endsWith('/status') && !posted) return {ok:false,status:404,payload:{status:'not_found'}};
        return {ok:true,status:200,payload:{status:'revealed_pending_attestation'}};
      });
      const result = await submit(buildApp(),{...longReading(), compute_receipt:{ fake:true }});
      expect(result.status).toBe(200);
      expect(jobs).toEqual([{commit:result.body.commitHash,task:'pressure-profile-v1',height:999,pa:100828,factor:2000}]);
      const reveal = mockFetchCore4Json.mock.calls.find(c => c[0].endsWith('/reveal'))![1].body;
      expect(reveal.compute_receipt).toEqual(result.body.computeReceipt);
      expect(reveal.compute_receipt.worker_id).toBe(pub);
      expect(result.body.pressureProfile.pressurePa).toBe(100828);
      expect(result.body.rewardAmount).toBeUndefined();
      expect(result.body.blockInclusion).toBeUndefined();
      expect(result.body.status).toBe('admitted_pending_inclusion');
      expect(result.body.relayAdmission).toMatchObject({ commitAccepted:true, revealAccepted:true });
      expect(mockFetchCore4Json.mock.calls.some(c => c[0].startsWith('/addresses/'))).toBe(false);

      // A lost response must be recoverable without another job or a second
      // commit/reveal. The archived receipt may be from an earlier tier.
      const included = {commit_id:result.body.commitHash,station_id:STATION,
        revealed_at:1000,status:'revealed_attested',contribution_type:'contribution',
        compute_receipt:result.body.computeReceipt};
      const tip = {...node,chain_height:5200,weather_work:{...node.weather_work,work_factor:4000}};
      for (const [change,expected] of [[{},200],[{station_id:'different'},503],
            [{compute_receipt:null},503],[{revealed_at:5200},503]] as const) {
        mockFetchCore4Json.mockClear();
        mockFetchCore4Json.mockResolvedValueOnce({ok:true,status:200,payload:tip})
          .mockResolvedValueOnce({ok:true,status:200,payload:{...included,...change}});
        const retry = await submit(buildApp(), longReading());
        expect(retry.status).toBe(expected);
        if (expected === 200) {
          expect(retry.body.computeReceipt).toEqual(result.body.computeReceipt);
          expect(retry.body.recovered).toBe(true);
          expect(retry.body.status).toBe('revealed_attested');
          expect(retry.body.rewardAmount).toBeUndefined();
        }
        expect(mockFetchCore4Json.mock.calls).toHaveLength(2);
        expect(jobs).toHaveLength(1);
      }
    } finally {
      await new Promise<void>(resolve => server.close(resolve));
      fs.rmdirSync(dir);
    }
  });
});
