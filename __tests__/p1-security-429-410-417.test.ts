/**
 * Tests for P1 security fixes:
 *  #429 — Station ownership bypass
 *  #410 — /user/:userId/computational returns ALL users' data
 *  #417 — Float arithmetic on WRF currency amounts
 */

import express from 'express';
import request from 'supertest';
import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { computationalNodes, computationalWorkProofs } from '../shared/schema.js';
import { wrfToBaseUnits, baseUnitsToWrf, WRF_UNITS_PER_COIN } from '../shared/currency.js';

// The real routers run below. Only the session, the database connections and the storage step are stand-ins.
let mockUser: Record<string, unknown> | undefined;
const mockAuth = (req: any, _res: any, next: any) => {
  req.user = mockUser;
  next();
};
const mockPoolQuery = jest.fn();
const mockPersist = jest.fn();
const mockSql: Array<{ sql: string; params: unknown[] }> = [];
// Drizzle builds the real SQL and hands it here instead of to a server.
const mockDrizzle = drizzle(async (sql, params) => {
  mockSql.push({ sql, params });
  return { rows: [] };
});

jest.mock('../server/middleware/auth-middleware.js', () => ({
  authenticateToken: (...a: [any, any, any]) => mockAuth(...a),
}));
jest.mock('../server/middleware/auth.js', () => ({
  authenticateJWT: (...a: [any, any, any]) => mockAuth(...a),
}));
jest.mock('../server/db.js', () => ({ pool: { query: (...a: unknown[]) => mockPoolQuery(...a) } }));
jest.mock('../database/index.js', () => ({
  get db() {
    return mockDrizzle;
  },
}));
jest.mock('../server/services/weather-submission-persistence.js', () => ({
  persistWeatherSubmission: (...a: unknown[]) => mockPersist(...a),
}));
jest.mock('../server/services/reward-payout-client.js', () => ({
  submitPayout: jest.fn(),
  isValidPayoutAddress: jest.fn(),
}));
jest.mock('../server/controllers/enhanced-weather-controller', () => jest.fn().mockImplementation(() => ({})));

const appWith = (path: string, router: any) => express().use(express.json()).use(path, router);

// ---------------------------------------------------------------------------
// #417 — Integer currency arithmetic
// ---------------------------------------------------------------------------

describe('#417 — WRF currency integer arithmetic', () => {
  it('converts display amount to base units without float precision loss', () => {
    // 0.1 + 0.2 in floats is 0.30000000000000004
    const a = wrfToBaseUnits(0.1);
    const b = wrfToBaseUnits(0.2);
    expect(a + b).toBe(wrfToBaseUnits(0.3));
  });

  it('computes fee as integer division (amount / 1000)', () => {
    const amount = 1.0; // 1 WRF
    const baseUnits = wrfToBaseUnits(amount); // 100_000_000n
    const fee = baseUnits / 1000n;
    expect(fee).toBe(100_000n);
    // Old float: 1.0 * 0.001 = 0.001 — equivalent in base units
    expect(fee).toBe(wrfToBaseUnits(0.001));
  });

  it('handles whale voter threshold (10,000 WRF) exactly', () => {
    const threshold = 10_000n * WRF_UNITS_PER_COIN;
    // Exactly at threshold — should be whale
    const exact = wrfToBaseUnits(10_000);
    expect(exact >= threshold).toBe(true);
    // Just below — should not be whale
    const below = wrfToBaseUnits(9_999.99999999);
    expect(below >= threshold).toBe(false);
  });

  it('round-trips through base units without precision loss', () => {
    const amounts = [0, 0.001, 0.5, 1, 100, 99999.12345678];
    for (const amt of amounts) {
      const base = wrfToBaseUnits(amt);
      const display = baseUnitsToWrf(base);
      expect(wrfToBaseUnits(Number(display))).toBe(base);
    }
  });

  it('correctly computes fee for large amounts', () => {
    // 1,000,000 WRF — float * 0.001 may lose precision
    const amount = 1_000_000;
    const baseUnits = wrfToBaseUnits(amount);
    const fee = baseUnits / 1000n;
    expect(fee).toBe(wrfToBaseUnits(1_000));
  });
});

// ---------------------------------------------------------------------------
// #429 — Station ownership check on POST /api/weather/data
// ---------------------------------------------------------------------------

describe('#429 — Station ownership validation', () => {
  const OWNER = '0x' + 'a'.repeat(40);
  const reading = { location: '46.8,-92.0', data: { temperature: 20 } };
  const post = (body: object) =>
    request(appWith('/api/weather', require('../server/routes/weather-routes.js')))
      .post('/api/weather/data')
      .send(body);

  beforeEach(() => {
    mockUser = { id: 1, address: OWNER };
    mockPoolQuery.mockReset().mockResolvedValue({ rows: [{ '?column?': 1 }] });
    mockPersist.mockReset().mockResolvedValue({});
  });

  it('stores a reading from the owner (the refusals below are not vacuous)', async () => {
    const res = await post({ ...reading, stationId: 'pws-1' });
    expect(res.status).toBe(201);
    expect(mockPoolQuery.mock.calls[0][1]).toEqual(['pws-1', OWNER]);
    expect(mockPersist).toHaveBeenCalledTimes(1);
  });

  it('does not store a reading without a stationId', async () => {
    const res = await post(reading);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(mockPersist).not.toHaveBeenCalled();
  });

  it.todo('answers 400, not 500, when stationId is missing from the request body');

  it.each([
    ['missing', { id: 1 }],
    ['"unknown"', { id: 1, address: 'unknown' }],
  ])('rejects when the session wallet address is %s', async (_what, user) => {
    mockUser = user;
    const res = await post({ ...reading, stationId: 'pws-1' });
    expect(res.status).toBe(401);
    expect(mockPoolQuery).not.toHaveBeenCalled();
    expect(mockPersist).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #410 — Computational endpoint scope (schema and the query the route sends)
// ---------------------------------------------------------------------------

describe('#410 — Computational work proof user scoping', () => {
  it('computationalWorkProofs table has no userId column (nodeId link required)', () => {
    // The schema constraint: a query MUST join through computationalNodes to
    // associate work proofs with a user, because a proof has no user of its own.
    // The join is: computationalWorkProofs.nodeId → computationalNodes.nodeId
    //   → computationalNodes.operatorAddress = users.walletAddress
    //   → users.id = :userId
    const proofs = getTableColumns(computationalWorkProofs);
    expect(Object.keys(proofs)).not.toContain('userId');
    expect(Object.values(proofs).map((column) => column.name)).not.toContain('user_id');

    // The columns the join path above relies on.
    const nodes = getTableColumns(computationalNodes);
    expect(proofs.nodeId.name).toBe('node_id');
    expect(nodes.nodeId.name).toBe('node_id');
    expect(nodes.operatorAddress.name).toBe('operator_address');
  });

  it('reads only proofs joined to the requested user, so a user with no nodes gets none', async () => {
    mockUser = { id: 7 };
    mockSql.length = 0;
    const { default: rewards } = await import('../server/routes/rewards.js');
    const res = await request(appWith('/rewards', rewards)).get('/rewards/user/7/computational');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ computationalWork: [] });
    expect(mockSql).toHaveLength(1);
    const { sql, params } = mockSql[0];
    // An outer join would keep proofs that belong to nobody.
    expect(sql.match(/\b(\w+) join "\w+"/g)).toEqual(['inner join "computational_nodes"', 'inner join "users"']);
    expect(sql).toContain('"computational_work_proofs"."node_id" = "computational_nodes"."node_id"');
    expect(sql).toContain('"computational_nodes"."operator_address" = "users"."wallet_address"');
    expect(sql).toContain('where "users"."id" = $1');
    expect(params).toEqual([7]);
  });
});
