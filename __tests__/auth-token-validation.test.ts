/**
 * Tests for WRFCOIN_OPERATOR_TOKEN validation (PR #499 review follow-up).
 *
 * fetchCore4Json (server/websocket/index.ts) must throw when
 *            WRFCOIN_OPERATOR_TOKEN is not set.
 */

import { describe, expect, it, beforeEach, afterEach, jest } from '@jest/globals';

const ORIGINAL_ENV = { ...process.env };

// ---------------------------------------------------------------------------
// Mocks — declared before any subject imports
// ---------------------------------------------------------------------------

// Silence logger side-effects (file transports, etc.)
jest.mock('../server/utils/logger.js', () => ({
  appLogger: {
    info: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
  },
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('../utils/logger.js', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
  },
}));

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  jest.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// fetchCore4Json throws when WRFCOIN_OPERATOR_TOKEN is unset
// ---------------------------------------------------------------------------

describe('fetchCore4Json — WRFCOIN_OPERATOR_TOKEN guard (#499)', () => {
  beforeEach(() => {
    delete process.env.WRFCOIN_OPERATOR_TOKEN;
  });

  it('throws when WRFCOIN_OPERATOR_TOKEN is not set', async () => {
    const { fetchCore4Json } = await import('../server/websocket/index.js');

    await expect(fetchCore4Json('/blockchain')).rejects.toThrow(
      'WRFCOIN_OPERATOR_TOKEN is not set'
    );
  });

  it('throws when WRFCOIN_OPERATOR_TOKEN is an empty string', async () => {
    process.env.WRFCOIN_OPERATOR_TOKEN = '';
    const { fetchCore4Json } = await import('../server/websocket/index.js');

    // Empty string is falsy — the guard `if (!token)` catches it
    await expect(fetchCore4Json('/blockchain')).rejects.toThrow(
      'WRFCOIN_OPERATOR_TOKEN is not set'
    );
  });
});
