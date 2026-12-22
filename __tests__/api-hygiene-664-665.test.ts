/**
 * Tests for API hygiene fixes:
 *   #664 — CORS allowlist no longer contains http://0.0.0.0:5000
 */

import { describe, it, expect, afterEach } from '@jest/globals';

// ─── Module mocks (paths without .js to match moduleNameMapper) ───────────────

const mockLogger = {
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  http: jest.fn(),
};

jest.mock('../server/utils/logger', () => ({
  __esModule: true,
  default: jest.fn(() => mockLogger),
  securityLogger: mockLogger,
  appLogger: mockLogger,
  privacyLogger: mockLogger,
  governanceLogger: mockLogger,
  crosschainLogger: mockLogger,
  walletLogger: mockLogger,
  iotLogger: mockLogger,
  weatherLogger: mockLogger,
}));

// ─── #664: CORS allowlist ─────────────────────────────────────────────────────

describe('#664 CORS — http://0.0.0.0:5000 removed from allowlist', () => {
  // Import the real module once (validateOrigin reads NODE_ENV at call-time,
  // so we can change the env without resetting the module registry).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const corsModule = require('../shared/middleware/cors-config') as {
    validateOrigin: (origin: string) => string | false;
    corsConfig: { ALLOWED_ORIGINS: string[] };
  };

  const origEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = origEnv;
  });

  it('rejects http://0.0.0.0:5000 in production (not a valid browser origin)', () => {
    process.env.NODE_ENV = 'production';
    expect(corsModule.validateOrigin('http://0.0.0.0:5000')).toBe(false);
  });

  it('ALLOWED_ORIGINS export does not contain http://0.0.0.0:5000', () => {
    expect(corsModule.corsConfig.ALLOWED_ORIGINS).not.toContain('http://0.0.0.0:5000');
  });

  it('still allows legitimate localhost origins', () => {
    process.env.NODE_ENV = 'development';
    expect(corsModule.validateOrigin('http://localhost:3000')).toBeTruthy();
    expect(corsModule.validateOrigin('http://127.0.0.1:3000')).toBeTruthy();
  });
});
