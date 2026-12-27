/**
 * Defense-in-depth hardening of the enhanced entrypoint's raw handler.
 *
 * `enhanced_unified_api_optimized.ts` starts a listener on import, so the raw
 * handler is pinned the same way as enhanced-api-error-envelope.test.ts: by
 * reading the source that ships. The behavior behind the guards (operator
 * token check, wormhole gate, store bound, CORS) is exercised at runtime.
 */
import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ENTRYPOINT = readFileSync(
  path.join(__dirname, '..', 'server', 'enhanced_unified_api_optimized.ts'),
  'utf8'
);

/** Source of one raw-handler branch: from its route match to the next `} else if`. */
function branch(marker: string): string {
  const start = ENTRYPOINT.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const next = ENTRYPOINT.indexOf('\n    } else if', start + marker.length);
  return ENTRYPOINT.slice(start, next === -1 ? undefined : next);
}

describe('raw maintenance routes require the operator bearer', () => {
  const routes: Array<[string, string]> = [
    ['cache clear', "path === '/api/cache/clear' && req.method === 'POST'"],
    ['sms queue', "path === '/api/transport/sms/observations/queue' &&"],
    ['wormhole inbound', "path === '/api/bridges/wormhole/inbound/process'"],
    ['wormhole outbound', "path === '/api/bridges/wormhole/outbound/initiate'"],
  ];

  it.each(routes)('%s checks hasOperatorToken before doing work', (_n, marker) => {
    const src = branch(marker);
    const guard = src.indexOf('hasOperatorToken(req)');
    expect(guard).toBeGreaterThan(-1);
    expect(src).toContain("error(401, 'Operator bearer token required'");
    // The guard precedes every side effect in the branch.
    for (const effect of ['cacheManager.clear', 'listQueue', 'processInboundTransfer(', 'initiateOutboundTransfer(']) {
      const at = src.indexOf(effect);
      if (at !== -1) expect(guard).toBeLessThan(at);
    }
  });

  it.each(routes.slice(2))('%s is 404 unless the upstream is configured', (_n, marker) => {
    expect(branch(marker)).toContain('isWormholeBridgeEnabled()');
  });
});

describe('wallet login error body', () => {
  it('does not echo exception text', () => {
    const src = branch("path === '/api/auth/wallet-login' && req.method === 'POST'");
    expect(src).toContain("error(401, 'Wallet login failed', null, 'WALLET_LOGIN_FAILED')");
    expect(src).not.toMatch(/error\(401,\s*e instanceof Error/);
  });
});

describe('operator token helper', () => {
  const { hasOperatorToken } = require('../server/middleware/operator-token-auth');
  const saved = process.env.WRFCOIN_OPERATOR_TOKEN;
  beforeEach(() => {
    process.env.WRFCOIN_OPERATOR_TOKEN = 'test-operator-token-value';
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.WRFCOIN_OPERATOR_TOKEN;
    else process.env.WRFCOIN_OPERATOR_TOKEN = saved;
  });

  it('rejects missing and wrong bearers, accepts the configured one', () => {
    expect(hasOperatorToken({ headers: {} })).toBe(false);
    expect(hasOperatorToken({ headers: { authorization: 'Bearer nope' } })).toBe(false);
    expect(
      hasOperatorToken({ headers: { authorization: 'Bearer test-operator-token-value' } })
    ).toBe(true);
  });
});

describe('wormhole gate and bounded state', () => {
  const svc = require('../server/services/wormhole-transfer-service');
  const savedUrl = process.env.WORMHOLE_OPERATOR_API_URL;
  afterEach(() => {
    if (savedUrl === undefined) delete process.env.WORMHOLE_OPERATOR_API_URL;
    else process.env.WORMHOLE_OPERATOR_API_URL = savedUrl;
    svc.__resetWormholeTransferTestState();
  });

  it('is disabled unless WORMHOLE_OPERATOR_API_URL is set', () => {
    delete process.env.WORMHOLE_OPERATOR_API_URL;
    expect(svc.isWormholeBridgeEnabled()).toBe(false);
    process.env.WORMHOLE_OPERATOR_API_URL = '  ';
    expect(svc.isWormholeBridgeEnabled()).toBe(false);
    process.env.WORMHOLE_OPERATOR_API_URL = 'https://operator.example/unlock';
    expect(svc.isWormholeBridgeEnabled()).toBe(true);
  });

  it('caps the in-memory transfer store and evicts the oldest', async () => {
    const db = { execute: async () => ({ rows: [] }) } as any;
    const first = await svc.initiateOutboundTransfer(
      { sender: 'a', recipient: 'b', amount: '1' },
      db
    );
    for (let i = 0; i < svc.MAX_IN_MEMORY_TRANSFERS + 5; i++) {
      await svc.initiateOutboundTransfer({ sender: 'a', recipient: 'b', amount: '1' }, db);
    }
    expect(svc.__wormholeTransferStoreSize()).toBe(svc.MAX_IN_MEMORY_TRANSFERS);
    expect(await svc.getWormholeTransfer(first.transferId, db)).toBeFalsy();
  });
});

describe('credentialed CORS allowlist', () => {
  const { validateOrigin } = require('../shared/middleware/cors-config');

  it.each([
    'https://wrfcoin.replit.app',
    'https://x.replit.app',
    'https://x.repl.co',
    'https://x.replit.dev',
  ])('rejects %s', (origin) => {
    expect(validateOrigin(origin)).toBe(false);
  });

  it('accepts what CORS_ORIGIN lists and no sibling of it, in every environment', () => {
    const saved = { ...process.env };
    try {
      for (const environment of ['production', 'staging', 'development']) {
        process.env.NODE_ENV = environment;
        process.env.CORS_ORIGIN = 'https://wrfcoin.com';
        jest.isolateModules(() => {
          const cors = require('../shared/middleware/cors-config');
          expect(cors.validateOrigin('https://wrfcoin.com')).toBe('https://wrfcoin.com');
          for (const origin of ['https://x.wrfcoin.app', 'https://wrfcoin.app', 'https://x.replit.app', 'https://x.repl.co', 'https://x.replit.dev', 'https://other.wrfcoin.com', 'https://wrfcoin.com.evil.example', 'http://wrfcoin.com']) {
            expect(cors.validateOrigin(origin)).toBe(false);
          }
          const headers: Record<string, string> = {};
          const response = { setHeader: (name: string, value: string) => { headers[name] = value; } };
          expect(cors.applyRawCorsHeaders(response, 'https://x.wrfcoin.app')).toBe(false);
          expect(headers).toEqual({});
        });
      }
    } finally {
      process.env = saved;
    }
  });

  it('accepts every public origin the site can be served from, once configured', () => {
    const saved = { ...process.env };
    const origins = ['https://wrfcoin.com', 'https://www.wrfcoin.com', 'https://node.example.ts.net'];
    try {
      process.env.NODE_ENV = 'production';
      process.env.CORS_ORIGIN = origins.join(',');
      jest.isolateModules(() => {
        const cors = require('../shared/middleware/cors-config');
        for (const origin of origins) expect(cors.validateOrigin(origin)).toBe(origin);
      });
    } finally {
      process.env = saved;
    }
  });

  // Jest resolves the .js copy to the .ts file; the source scan below covers it.
  it('the .cjs copy trusts only the configured origins in production', () => {
    const saved = { ...process.env };
    try {
      process.env.NODE_ENV = 'production';
      process.env.CORS_ORIGIN = 'https://wrfcoin.com';
      jest.isolateModules(() => {
        const { validateOrigin: validate } = require('../shared/middleware/cors-config.cjs');
        expect(validate('https://wrfcoin.com')).toBe('https://wrfcoin.com');
        for (const origin of ['https://x.wrfcoin.app', 'https://wrfcoin.app', 'https://x.replit.app']) {
          expect(validate(origin)).toBe(false);
        }
      });
    } finally {
      process.env = saved;
    }
  });

  it('no source file names a retired origin', () => {
    const { execFileSync } = require('node:child_process');
    const files: string[] = execFileSync('git', ['ls-files', 'server', 'middleware', 'shared', 'utils'], { encoding: 'utf8' })
      .split('\n')
      .filter((file: string) => /\.(ts|js|cjs)$/.test(file) && require('node:fs').existsSync(file));
    expect(files.length).toBeGreaterThan(100);
    const hosted = /(?:replit\\?\.(?:app|dev)|repl\\?\.co|wrfcoin\\?\.app)\b/;
    expect(files.filter((file) => hosted.test(require('node:fs').readFileSync(file, 'utf8')))).toEqual([]);
  });

  it('has no built-in origin besides loopback', () => {
    const { corsConfig } = require('../shared/middleware/cors-config');
    for (const origin of corsConfig.ALLOWED_ORIGINS) {
      expect(new URL(origin).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    }
  });
});
