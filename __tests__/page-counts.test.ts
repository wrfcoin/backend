/** Private page counts: only words from the list, nothing about the visitor, and nothing refused is logged. */
import express from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { MAX_PER_MINUTE, PAGES, RETENTION_DAYS, createPageCountRouter } from '../server/routes/page-count-routes.js';
import { readUsageCounts } from '../server/routes/usage-counts-routes.js';

const NOW = Date.parse('2026-07-01T23:59:30Z');
const saved = process.env.PAGE_COUNTS_ENABLED;
beforeEach(() => { process.env.PAGE_COUNTS_ENABLED = 'true'; });
afterAll(() => { if (saved === undefined) delete process.env.PAGE_COUNTS_ENABLED; else process.env.PAGE_COUNTS_ENABLED = saved; });

/** The same two parsers in the same order as the entrypoint (checked below), and Express's own error handler. */
function app(execute: any, now = () => NOW) {
  const a = express();
  a.use('/api/page-counts', express.text({ type: () => true, limit: 64 }));
  a.use(express.json());
  a.use('/api/page-counts', createPageCountRouter({ execute, now }));
  return a;
}
const send = (a: express.Express, body: string, type = 'text/plain') => request(a).post('/api/page-counts').set('Content-Type', type).send(body);

test('the entrypoint reads this body as short plain text, ahead of the JSON parser', () => {
  const entry = readFileSync('server/enhanced_unified_api_optimized.ts', 'utf8');
  const text = entry.indexOf("app.use('/api/page-counts', express.text({ type: () => true, limit: 64 }));");
  expect(text).toBeGreaterThan(0);
  expect(text).toBeLessThan(entry.indexOf("app.use(express.json({ limit: '1mb'"));
});

test('off: 404 and no database', async () => {
  delete process.env.PAGE_COUNTS_ENABLED;
  const execute = jest.fn();
  expect((await send(app(execute), 'map')).status).toBe(404);
  expect(execute).not.toHaveBeenCalled();
});

test('one word becomes one count for the UTC day; no header, address or cookie reaches the database', async () => {
  const execute = jest.fn(async () => ({ rows: [{ opens: 2 }] }));
  const r = await send(app(execute), 'map').set({ 'User-Agent': 'Example/1', Cookie: 'id=secret', Referer: 'https://example.org/x', 'X-Forwarded-For': '203.0.113.9' });
  expect([r.status, r.text, r.headers['set-cookie']]).toEqual([204, '', undefined]);
  expect(execute.mock.calls).toEqual([[expect.stringContaining('INSERT INTO page_counts (day, page)'), ['2026-07-01', 'map']]]);
});

describe('anything else', () => {
  const written: string[] = [];
  const names = ['log', 'info', 'warn', 'error'] as const;
  let spies: jest.SpyInstance[];
  beforeEach(() => {
    written.length = 0;
    process.env.NODE_ENV = 'development'; // Express prints errors itself outside "test"
    spies = names.map(n => jest.spyOn(console, n).mockImplementation((...a: any[]) => { written.push(a.map(x => (x instanceof Error ? `${x.stack} ${JSON.stringify(x)}` : String(x))).join(' ')); }));
    spies.push(...(['stdout', 'stderr'] as const).map(n => jest.spyOn(process[n], 'write').mockImplementation(((x: any) => { written.push(String(x)); return true; }) as any)));
  });
  afterEach(() => { spies.forEach(s => s.mockRestore()); process.env.NODE_ENV = 'test'; });
  const SECRET = 'SECRETVALUE';
  test.each([
    ['an unknown word', SECRET, 'text/plain', 400], ['an address of a page', `/station/${SECRET}`, 'text/plain', 400], ['JSON', `{"page":"${SECRET}"}`, 'application/json', 400],
    ['broken JSON', `{"page":"${SECRET}`, 'application/json', 400], ['a form', `page=${SECRET}`, 'application/x-www-form-urlencoded', 400],
    ['too much text', `map ${SECRET}`.padEnd(200, 'x'), 'text/plain', 413], ['nothing', '', 'text/plain', 400], ['a listed word with a space', 'map ', 'text/plain', 400],
  ])('%s is refused, not stored, not repeated and not logged', async (_n, body, type, status) => {
    const execute = jest.fn();
    const r = await send(app(execute), body, type);
    expect(r.status).toBe(status);
    expect(r.text).not.toContain('SECRETVALUE');
    expect(execute).not.toHaveBeenCalled();
    expect(written.join('\n')).not.toContain('SECRETVALUE');
  });
});

test('a flood is not written to the database; the next minute counts again', async () => {
  let at = NOW;
  const execute = jest.fn(async () => ({ rows: [{ opens: 2 }] }));
  const a = app(execute, () => at);
  for (let i = 0; i < MAX_PER_MINUTE + 5; i++) await send(a, 'home');
  expect(execute).toHaveBeenCalledTimes(MAX_PER_MINUTE);
  at += 60_000;
  await send(a, 'home');
  expect(execute).toHaveBeenLastCalledWith(expect.any(String), ['2026-07-02', 'home']);
}, 30_000);

test('a database that is away is a 503 without detail', async () => {
  const r = await send(app(async () => { throw new Error('connect ECONNREFUSED 192.0.2.1'); }), 'map');
  expect([r.status, r.text]).toEqual([503, '']);
});

const url = process.env.BACKFILL_TEST_PG_URL;
(url ? describe : describe.skip)('real PostgreSQL', () => {
  const schema = 'page_counts_test';
  const pool = new Pool({ connectionString: url, options: `-c search_path=${schema},public`, max: 8 });
  const execute = async (sql: string, params?: unknown[]) => pool.query(sql, params as any[]) as any;
  beforeAll(async () => { await pool.query(`CREATE SCHEMA ${schema}`); await pool.query(readFileSync('drizzle/migrations/0058_page_counts.sql', 'utf8')); });
  afterAll(async () => { await pool.query(`DROP SCHEMA ${schema} CASCADE`); await pool.end(); });
  beforeEach(async () => { await pool.query('TRUNCATE page_counts'); });
  const all = async () => (await pool.query('SELECT day::text AS day, page, opens FROM page_counts ORDER BY day, page')).rows;

  test('openings at the same moment all count, and the table has nothing but day, page and number', async () => {
    const a = app(execute);
    expect((await Promise.all(Array.from({ length: 20 }, () => send(a, 'map')))).map(r => r.status)).toEqual(Array(20).fill(204));
    expect(await all()).toEqual([{ day: '2026-07-01', page: 'map', opens: 20 }]);
    const { rows } = await pool.query('SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY 1', [schema, 'page_counts']);
    expect(rows.map(r => r.column_name)).toEqual(['day', 'opens', 'page']);
  });
  test('the table takes every listed word and nothing with an address in it', async () => {
    for (const page of PAGES) await pool.query('INSERT INTO page_counts (day, page) VALUES ($1, $2)', ['2026-07-01', page]);
    for (const page of ['/map', 'Map', 'st_0123', 'a b', '0x1']) await expect(pool.query('INSERT INTO page_counts (day, page) VALUES ($1, $2)', ['2026-07-01', page])).rejects.toThrow(/page_counts_page_check/);
  });
  test(`days older than ${RETENTION_DAYS} are cleared by the first opening of a day`, async () => {
    await pool.query("INSERT INTO page_counts (day, page) VALUES ('2026-07-01'::date - 401, 'map'), ('2026-07-01'::date - 400, 'map')");
    await send(app(execute), 'home');
    expect((await all()).map(r => r.page)).toEqual(['map', 'home']);
  });
  test('the operator sees the last 30 days, and only while it is on', async () => {
    await pool.query("INSERT INTO page_counts (day, page, opens) VALUES ('2026-07-01', 'map', 3), ('2026-06-02', 'home', 2), ('2026-06-01', 'home', 9)");
    const read = async () => readUsageCounts({ execute }, null, NOW);
    expect((await read()).pageCounts).toEqual([{ day: '2026-06-02', page: 'home', opens: 2 }, { day: '2026-07-01', page: 'map', opens: 3 }]);
    delete process.env.PAGE_COUNTS_ENABLED;
    const off = await read();
    expect([off.pageCounts, off.unavailable.includes('pageCounts')]).toEqual([null, false]);
  });
});
