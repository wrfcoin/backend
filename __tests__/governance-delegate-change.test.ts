/**
 * Changing a delegate, against real PostgreSQL (BACKFILL_TEST_PG_URL, the CI service container): the old choice
 * survives anything that goes wrong, and two changes at once leave exactly one. Addresses are invented.
 */
import { readFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

const holder: { db: any } = { db: null };
jest.mock('../server/db.js', () => ({ db: new Proxy({}, { get: (_t, k) => { const v = holder.db[k]; return typeof v === 'function' ? v.bind(holder.db) : v; } }) }));
const ME = `0x${'a1'.repeat(20)}`;
const asMe = (req: any, _res: any, next: any) => { req.user = { address: ME }; next(); };
jest.mock('../server/middleware/authMiddleware.js', () => ({ requireAuth: asMe, requireAdmin: asMe }));

const url = process.env.BACKFILL_TEST_PG_URL;
(url ? describe : describe.skip)('POST /governance/delegate', () => {
  const schema = 'delegate_change_test';
  const client = postgres(url as string, { max: 6, onnotice: () => {}, connection: { search_path: schema } });
  const to = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
  const migration = readFileSync('drizzle/migrations/0055_one_active_delegation.sql', 'utf8');
  let app: express.Express;
  const change = (body: unknown) => request(app).post('/governance/delegate').send(body as object);
  const active = async () => (await client.unsafe('SELECT delegate, amount FROM governance_delegations WHERE delegator = $1 AND active ORDER BY id', [ME])).map((r) => ({ ...r }));

  beforeAll(async () => {
    holder.db = drizzle(client);
    await client.unsafe(`CREATE SCHEMA ${schema}`);
    await client.unsafe(/CREATE TABLE IF NOT EXISTS "governance_delegations"[\s\S]*?\n\);/.exec(readFileSync('drizzle/migrations/0000_baseline_schema.sql', 'utf8'))![0]);
    const { default: router } = await import('../server/routes/governance-routes.js');
    app = express();
    app.use(express.json());
    app.use('/governance', router);
  });
  afterAll(async () => { await client.unsafe(`DROP SCHEMA ${schema} CASCADE`); await client.end(); });
  beforeEach(async () => {
    await client.unsafe('DROP INDEX IF EXISTS governance_delegations_one_active');
    await client.unsafe('TRUNCATE governance_delegations');
    expect((await change({ delegate: to(1), amount: '5' })).status).toBe(201);
  });

  it('replaces the choice and keeps the old one as history', async () => {
    expect((await change({ delegate: to(2), amount: '12345678901234567890.123456789012345678' })).status).toBe(201);
    expect(await active()).toEqual([{ delegate: to(2), amount: '12345678901234567890.123456789012345678' }]);
    expect((await client.unsafe('SELECT count(*)::int AS n FROM governance_delegations'))[0].n).toBe(2);
    expect((await change({ delegate: to(3) })).status).toBe(201);
    expect(await active()).toEqual([{ delegate: to(3), amount: '0' }]);
  });

  it.each([
    ['text for an amount', { amount: 'lots' }], ['a negative amount', { amount: '-1' }], ['NaN, which PostgreSQL would accept', { amount: 'NaN' }],
    ['an exponent', { amount: 1e21 }], ['an object for an amount', { amount: { gt: 1 } }],
    ['no delegate', { delegate: '' }], ['an object for a delegate', { delegate: { a: 1 } }], ['a delegate with spaces', { delegate: '0x1 0x2' }],
    ['themselves in other capitals', { delegate: `0x${'A1'.repeat(20)}` }],
  ])('%s is a 400 and the old choice stands', async (_name, over) => {
    expect((await change({ delegate: to(2), amount: '1', ...over })).status).toBe(400);
    expect(await active()).toEqual([{ delegate: to(1), amount: '5' }]);
  });

  it('a failed insert keeps the old choice', async () => {
    await client.unsafe(`ALTER TABLE governance_delegations ADD CONSTRAINT refuse_two CHECK (delegate <> '${to(2)}')`);
    try {
      expect((await change({ delegate: to(2), amount: '1' })).status).toBe(500);
      expect(await active()).toEqual([{ delegate: to(1), amount: '5' }]);
    } finally { await client.unsafe('ALTER TABLE governance_delegations DROP CONSTRAINT refuse_two'); }
  });

  it.each([['without the index', false], ['with the index', true]])('changes at the same moment leave exactly one, %s', async (_name, withIndex) => {
    if (withIndex) await client.unsafe(migration);
    for (let round = 0; round < 5; round += 1) {
      const all = await Promise.all([2, 3, 4, 5].map((n) => change({ delegate: to(n), amount: '1' })));
      expect(all.map((r) => r.status)).toEqual([201, 201, 201, 201]);
      expect(await active()).toHaveLength(1);
    }
  });

  it('the migration refuses existing duplicates and changes nothing, then guards other writers', async () => {
    const insert = () => client.unsafe('INSERT INTO governance_delegations (delegator, delegate) VALUES ($1, $2)', [ME, to(9)]);
    await insert();
    await expect(client.unsafe(migration)).rejects.toThrow(/1 delegator\(s\) have more than one active/);
    expect(await active()).toHaveLength(2);
    await client.unsafe('UPDATE governance_delegations SET active = false WHERE delegate = $1', [to(9)]);
    await client.unsafe(migration);
    await client.unsafe(migration); // rerunnable
    await expect(insert()).rejects.toMatchObject({ code: '23505' });
  });

  it('the migration passes quietly on a database without the table', async () => {
    const bare = postgres(url as string, { max: 1, onnotice: () => {}, connection: { search_path: 'pg_catalog' } });
    try { await bare.unsafe(migration); } finally { await bare.end(); }
  });
});
