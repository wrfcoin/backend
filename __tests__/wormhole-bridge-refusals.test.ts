import express from 'express';
import request from 'supertest';

import { createWormholeTransferRouter } from '../server/routes/wormhole-transfer-routes.js';
import {
  __resetWormholeTransferTestState,
  processInboundTransfer,
} from '../server/services/wormhole-transfer-service.js';

// The real login check needs Redis. This stand-in lets any bearer through.
jest.mock('../server/middleware/auth.js', () => ({
  authenticateJWT: (req: any, res: any, next: any) =>
    req.headers.authorization ? next() : res.status(401).json({ error: 'login' }),
}));

const NAMES = [
  'WORMHOLE_OPERATOR_API_URL',
  'WORMHOLE_GUARDIAN_RPC',
  'WORMHOLE_TEST_MODE',
  'WRFCOIN_OPERATOR_TOKEN',
] as const;
const saved = Object.fromEntries(NAMES.map(name => [name, process.env[name]]));
const inbound = {
  emitterChain: 2,
  emitterAddress: '0xabc',
  sequence: '1',
  recipient: '0x1111111111111111111111111111111111111111',
  amount: '100',
};
const outbound = {
  sender: '0x1111111111111111111111111111111111111111',
  recipient: '0x2222222222222222222222222222222222222222',
  amount: '50',
};

let db: { execute: jest.Mock };
let fetchMock: jest.SpyInstance;

beforeEach(() => {
  for (const name of NAMES) delete process.env[name];
  db = { execute: jest.fn(async () => ({ rows: [] })) };
  fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
  __resetWormholeTransferTestState();
});

afterEach(() => {
  fetchMock.mockRestore();
  for (const name of NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe('bridge routes while the bridge is switched off', () => {
  it.each([
    ['post', '/inbound/process', inbound],
    ['post', '/outbound/initiate', outbound],
    ['get', '/transfers/some-id', undefined],
  ] as const)('%s %s: login first, then not found, and nothing is touched', async (method, path, body) => {
    const app = express();
    app.use(express.json());
    app.use('/api/bridges/wormhole', createWormholeTransferRouter(db as any));
    const url = `/api/bridges/wormhole${path}`;

    expect((await request(app)[method](url).send(body)).status).toBe(401);
    const res = await request(app)[method](url).set('Authorization', 'Bearer x').send(body);

    expect(res.status).toBe(404);
    // The raw handler's answer for the same case.
    expect(res.body).toMatchObject({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Not found' },
    });
    expect(db.execute).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('inbound transfers while the bridge is switched on', () => {
  beforeEach(() => {
    process.env.WORMHOLE_OPERATOR_API_URL = 'https://operator.example/unlock';
    process.env.WORMHOLE_GUARDIAN_RPC = 'https://guardian.example';
    process.env.WRFCOIN_OPERATOR_TOKEN = 'test-operator-token-value';
  });

  it('refuses a signed message whose recipient and amount were not read from it', async () => {
    await expect(processInboundTransfer(inbound, db as any)).rejects.toThrow(
      'recipient and amount are not read from the signed message'
    );
    expect(db.execute).not.toHaveBeenCalled();
    // Only the lookup of the signed message, never the operator.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('https://guardian.example/');
  });

  it('writes nothing when the signed message is not found', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 404 }));

    await expect(processInboundTransfer(inbound, db as any)).rejects.toThrow('VAA not available yet');
    expect(db.execute).not.toHaveBeenCalled();
  });
});
