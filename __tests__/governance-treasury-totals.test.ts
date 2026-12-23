/**
 * Treasury totals against real PostgreSQL (BACKFILL_TEST_PG_URL, the CI service container): one asset only,
 * subtracted in SQL, exact decimal text, on both endpoints. All rows are invented.
 */
import { readFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

const holder: { db: any } = { db: null };
jest.mock('../server/db.js', () => ({ db: { execute: (q: unknown) => holder.db.execute(q) } }));

const url = process.env.BACKFILL_TEST_PG_URL;
(url ? describe : describe.skip)('treasury totals', () => {
  const schema = 'treasury_totals_test';
  const client = postgres(url as string, { max: 1, onnotice: () => {}, connection: { search_path: schema } });
  let app: express.Express;
  beforeAll(async () => {
    holder.db = drizzle(client);
    await client.unsafe(`CREATE SCHEMA ${schema}`);
    const ddl = readFileSync('drizzle/migrations/0019_governance_consolidated.sql', 'utf8');
    await client.unsafe(/CREATE TABLE IF NOT EXISTS "treasury_consolidated"[\s\S]*?\n\);/.exec(ddl)![0]);
    const { default: router } = await import('../server/routes/governance-routes.js');
    app = express();
    app.use('/governance', router);
  });
  afterAll(async () => { await client.unsafe(`DROP SCHEMA ${schema} CASCADE`); await client.end(); });
  beforeEach(async () => { await client.unsafe('TRUNCATE treasury_consolidated'); });

  let n = 0;
  const add = (amount: string, asset = 'WRF', status = 'executed', type = 'treasury_transaction') => client.unsafe(
    'INSERT INTO treasury_consolidated (transaction_id, transaction_type, token_address, amount, approval_status) VALUES ($1,$2,$3,$4,$5)', [`t${n++}`, type, asset, amount, status]);

  describe.each([['/governance/treasury', 'totalDeposits', 'totalWithdrawals'], ['/governance/analytics/treasury', 'totalInflow', 'totalOutflow']])('%s', (path, inField, outField) => {
    const read = async () => {
      const res = await request(app).get(path);
      expect(res.status).toBe(200);
      const d = res.body.data;
      return { asset: d.asset, balance: d.balance, in: d[inField], out: d[outField], count: d.transactionCount };
    };
    it('nothing recorded', async () => {
      expect(await read()).toEqual({ asset: 'WRF', balance: '0.00000000', in: '0.00000000', out: '0.00000000', count: 0 });
    });
    it('one unit in two assets is not two', async () => {
      await add('1'); await add('1', 'wrf:test');
      expect(await read()).toEqual({ asset: 'WRF', balance: '1.00000000', in: '1.00000000', out: '0.00000000', count: 1 });
    });
    it('keeps every digit of amounts a JavaScript number cannot hold', async () => {
      await add('9007199254740993'); await add('-9007199254740992'); await add('0.000000000000000001');
      expect(await read()).toEqual({ asset: 'WRF', balance: '1.000000000000000001', in: '9007199254740993.000000000000000001', out: '9007199254740992.00000000', count: 3 });
    });
    it('a pending or approved row, or a row that is not a transaction, moves nothing', async () => {
      await add('2.5'); await add('100', 'WRF', 'pending'); await add('-100', 'WRF', 'approved'); await add('7', 'WRF', 'executed', 'budget_allocation');
      expect(await read()).toEqual({ asset: 'WRF', balance: '2.50000000', in: '2.50000000', out: '0.00000000', count: 1 });
    });
    it('more paid out than taken in is negative', async () => {
      await add('1.25'); await add('-3');
      expect(await read()).toMatchObject({ balance: '-1.75000000', in: '1.25000000', out: '3.00000000' });
    });
  });
});
