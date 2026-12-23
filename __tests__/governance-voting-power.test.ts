/**
 * A delegated amount is what the delegator typed; nothing has checked it against a balance. It is shown apart,
 * marked not verified, and never counted as voting power. Real PostgreSQL (BACKFILL_TEST_PG_URL); invented addresses.
 */
import { readFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

const holder: { db: any } = { db: null };
jest.mock('../server/db.js', () => ({ db: new Proxy({}, { get: (_t, k) => { const v = holder.db[k]; return typeof v === 'function' ? v.bind(holder.db) : v; } }) }));

const url = process.env.BACKFILL_TEST_PG_URL;
(url ? describe : describe.skip)('voting power and delegated amounts', () => {
  const schema = 'voting_power_test';
  const client = postgres(url as string, { max: 2, onnotice: () => {}, connection: { search_path: schema } });
  const who = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
  let app: express.Express;
  const get = async (path: string) => { const r = await request(app).get(`/governance${path}`); expect(r.status).toBe(200); return r.body; };
  const delegate = (from: number, to: number, amount: string, active = true) => client.unsafe('INSERT INTO governance_delegations (delegator, delegate, amount, active) VALUES ($1,$2,$3,$4)', [who(from), who(to), amount, active]);

  beforeAll(async () => {
    holder.db = drizzle(client);
    await client.unsafe(`CREATE SCHEMA ${schema}`);
    const ddl = readFileSync('drizzle/migrations/0000_baseline_schema.sql', 'utf8');
    for (const table of ['governance_delegations', 'governance_votes']) {
      await client.unsafe(new RegExp(`CREATE TABLE IF NOT EXISTS "${table}" \\([\\s\\S]*?\\n\\);`).exec(ddl)![0].replace(/ REFERENCES "\w+"\("\w+"\)/g, ''));
    }
    const { default: router } = await import('../server/routes/governance-routes.js');
    app = express();
    app.use('/governance', router);
    await delegate(1, 9, '9007199254740993.5');
    await delegate(2, 9, '0.25');
    await delegate(3, 9, '77', false);
  });
  afterAll(async () => { await client.unsafe(`DROP SCHEMA ${schema} CASCADE`); await client.end(); });

  it('the total leaves a typed amount out and shows it apart, every digit kept', async () => {
    expect((await get(`/voting-power?address=${who(9)}`)).data).toEqual({
      address: who(9), delegatedPower: 0, participationBonus: 0, totalPower: 0,
      unverifiedDelegatedAmount: '9007199254740993.75', delegatedAmountStatus: 'not_verified',
    });
    expect((await get(`/voting-power?address=${who(8)}`)).data).toMatchObject({ totalPower: 0, unverifiedDelegatedAmount: '0' });
  });
  it.each([`/delegations/delegator/${who(1)}`, `/delegations?delegator=${who(1)}`])('%s gives the amount, not power', async (path) => {
    expect((await get(path)).delegations).toEqual([expect.objectContaining({ delegate: who(9), amount: '9007199254740993.5', votingPower: 0, amountStatus: 'not_verified' })]);
  });
  it('the list of delegates says the same', async () => {
    expect((await get('/analytics/delegates')).delegates).toEqual([expect.objectContaining({ address: who(9), delegatorCount: 2, amountStatus: 'not_verified' })]);
  });
});
