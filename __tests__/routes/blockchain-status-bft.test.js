/**
 * Tests GET /api/blockchain/status `bftFinalizedHeight` end-to-end against a
 * local HTTP core4 stub (no Jest dynamic-import mock needed).
 * Verifies valid positive integer values are exposed, and missing/401/zero/
 * malformed values return null without failing the status route or falling
 * back to blockHeight.
 */
const http = require('http');
const express = require('express');

let metricsHandler = (_req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('');
};
let lastMetricsAuth = null;

function startStub() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const path = (req.url || '').split('?')[0];
      if (path === '/metrics') {
        lastMetricsAuth = req.headers.authorization || null;
        return metricsHandler(req, res);
      }
      const jsonMap = {
        '/blockchain': { height: 65057, pending_transactions: 0 },
        '/network/info': { chain_id: '888', peer_count: 4, sync_status: 'synced' },
        '/mining/stats': { avg_block_time_secs: 80, difficulty: 1, total_transactions: 942 },
        '/transactions/stake/metrics': { account_count: 26 },
        '/network/upgrade': { scheduled: { entries: [] } },
      };
      if (Object.prototype.hasOwnProperty.call(jsonMap, path)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(jsonMap[path]));
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function getStatus(router) {
  const app = express();
  app.use('/api/blockchain', router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/blockchain/status`);
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('GET /api/blockchain/status bftFinalizedHeight', () => {
  let stub;
  let prevUrl;
  let prevToken;
  let blockchainRoutes;

  beforeAll(async () => {
    prevUrl = process.env.CORE4_API_URL;
    prevToken = process.env.WRFCOIN_READER_TOKEN;
    stub = await startStub();
    process.env.CORE4_API_URL = `http://127.0.0.1:${stub.address().port}`;
    process.env.WRFCOIN_READER_TOKEN = 'test-reader-token';
    blockchainRoutes = require('../../server/routes/blockchain-routes');
  });

  afterAll(async () => {
    if (prevUrl === undefined) delete process.env.CORE4_API_URL;
    else process.env.CORE4_API_URL = prevUrl;
    if (prevToken === undefined) delete process.env.WRFCOIN_READER_TOKEN;
    else process.env.WRFCOIN_READER_TOKEN = prevToken;
    await new Promise((resolve) => stub.close(resolve));
  });

  test('returns parsed positive integer from wrfcoin_chain_bft_finalized_height using Reader auth', async () => {
    lastMetricsAuth = null;
    metricsHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(
        [
          '# HELP wrfcoin_chain_bft_finalized_height BFT finalized height',
          '# TYPE wrfcoin_chain_bft_finalized_height gauge',
          'wrfcoin_chain_bft_finality_active 1',
          'wrfcoin_chain_bft_finalized_height 65055',
          'wrfcoin_chain_height 65057',
        ].join('\n')
      );
    };

    const { status, body } = await getStatus(blockchainRoutes);
    expect(status).toBe(200);
    expect(lastMetricsAuth).toBe('Bearer test-reader-token');
    expect(body.blockHeight).toBe(65057);
    expect(body.bftFinalizedHeight).toBe(65055);
  });

  test('returns null when metric is 0, missing, or malformed', async () => {
    for (const payload of [
      'wrfcoin_chain_bft_finalized_height 0\n',
      '# wrfcoin_chain_bft_finalized_height 65055\n',
      'wrfcoin_chain_height 65057\n',
      'wrfcoin_chain_bft_finalized_height NaN\n',
      'wrfcoin_chain_bft_finalized_height 65055.5\n',
    ]) {
      metricsHandler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(payload);
      };
      const { status, body } = await getStatus(blockchainRoutes);
      expect(status).toBe(200);
      expect(body.blockHeight).toBe(65057);
      expect(body.bftFinalizedHeight).toBeNull();
    }
  });

  test('returns null when bftFinalizedHeight exceeds blockHeight', async () => {
    metricsHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('wrfcoin_chain_bft_finalized_height 65058\n');
    };
    const { status, body } = await getStatus(blockchainRoutes);
    expect(status).toBe(200);
    expect(body.blockHeight).toBe(65057);
    expect(body.bftFinalizedHeight).toBeNull();
  });

  test('returns null and still 200 when /metrics returns 401 or closes connection', async () => {
    metricsHandler = (_req, res) => {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('unauthorized');
    };
    const first = await getStatus(blockchainRoutes);
    expect(first.status).toBe(200);
    expect(first.body.bftFinalizedHeight).toBeNull();

    metricsHandler = (req) => {
      req.socket.destroy();
    };
    const second = await getStatus(blockchainRoutes);
    expect(second.status).toBe(200);
    expect(second.body.bftFinalizedHeight).toBeNull();
  });
});
