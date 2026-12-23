/**
 * Streaks and badges of an operator profile, against real PostgreSQL (BACKFILL_TEST_PG_URL, the CI service
 * container) with the committed table definitions. The operator is invented.
 */
import { readFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { Pool } from 'pg';
import { createOperatorProfileRouter } from '../server/routes/operator-profile-routes.js';

const url = process.env.BACKFILL_TEST_PG_URL;
(url ? describe : describe.skip)('operator profile', () => {
  const schema = 'operator_profile_test';
  // A database clock far from UTC: a streak day is a UTC day whatever the session's time zone is.
  const pool = new Pool({ connectionString: url, options: `-c search_path=${schema} -c timezone=Pacific/Kiritimati` });
  const ddl = (file: string, table: string) => new RegExp(`CREATE TABLE IF NOT EXISTS "${table}" \\([\\s\\S]*?\\n\\);`).exec(readFileSync(`drizzle/migrations/${file}`, 'utf8'))![0];
  let n = 0;
  /** A new operator each time: the route keeps a profile for two minutes. */
  const operator = async () => {
    n += 1;
    const wallet = `0x${n.toString(16).padStart(40, 'c')}`;
    const id = (await pool.query('INSERT INTO users (username, email, password_hash, wallet_address) VALUES ($1, $2, $3, $4) RETURNING id', [`example${n}`, `example${n}@example.invalid`, 'x', wallet])).rows[0].id;
    return { wallet, id };
  };
  const submit = (id: number, daysAgo: number, time = '12:00') => pool.query(
    'INSERT INTO weather_submissions (user_id, submitted_at) VALUES ($1, (((now() AT TIME ZONE \'UTC\')::date - $2::int) + $3::time) AT TIME ZONE \'UTC\')', [id, daysAgo, time]);
  const db = { execute: (sql: string, params?: unknown[]) => pool.query(sql, params as any[]) };
  const profile = async (wallet: string, executor: any = db) => {
    const app = express();
    app.use('/api/operators', createOperatorProfileRouter(executor));
    return (await request(app).get(`/api/operators/${wallet}/profile`)).body.profile;
  };

  beforeAll(async () => {
    await pool.query(`CREATE SCHEMA ${schema}`);
    for (const [file, table] of [['0000_baseline_schema.sql', 'users'], ['0002_sensor_ingest.sql', 'weather_submissions'], ['0001_streak_social_gas.sql', 'streak_milestones_claimed'],
      ['0000_baseline_schema.sql', 'achievements'], ['0000_baseline_schema.sql', 'user_achievements']]) await pool.query(ddl(file, table));
    await pool.query(`INSERT INTO achievements (achievement_id, title, description, criteria, points, category, rarity) VALUES
      ('example_first', 'First reading', '-', '{}', 1, 'weather', 'common'), ('example_month', 'A whole month', '-', '{}', 5, 'weather', 'rare')`);
  });
  afterAll(async () => { await pool.query(`DROP SCHEMA ${schema} CASCADE`); await pool.end(); });

  it('two days through today, an earlier run of four, and an earned badge: 2, 4 and the badge', async () => {
    const { wallet, id } = await operator();
    for (const d of [0, 1, 10, 11, 12, 13]) await submit(id, d);
    await submit(id, 1, '23:59'); // a second reading on one day is still one day
    await submit(id, 1, '00:01');
    await pool.query('INSERT INTO user_achievements (user_id, achievement_id, status, progress) SELECT $1, id, \'completed\', 100 FROM achievements WHERE achievement_id = \'example_first\'', [id]);
    await pool.query('INSERT INTO user_achievements (user_id, achievement_id, status, progress) SELECT $1, id, \'in_progress\', 40 FROM achievements WHERE achievement_id = \'example_month\'', [id]);
    expect(await profile(wallet)).toMatchObject({ currentStreak: 2, longestStreak: 4, badges: ['First reading'] });
  });
  it('the current streak can be the longest, and it ends when today has no reading', async () => {
    const a = await operator();
    for (const d of [0, 1, 2]) await submit(a.id, d);
    expect(await profile(a.wallet)).toMatchObject({ currentStreak: 3, longestStreak: 3, badges: [] });
    const b = await operator();
    for (const d of [1, 2]) await submit(b.id, d);
    expect(await profile(b.wallet)).toMatchObject({ currentStreak: 0, longestStreak: 2 });
  });
  it('no readings: 0 and 0; a reading dated in the future counts for neither', async () => {
    const { wallet, id } = await operator();
    await submit(id, -1);
    expect(await profile(wallet)).toMatchObject({ currentStreak: 0, longestStreak: 0 });
  });
  it('badges that cannot be read are unknown, not none, and are asked for again', async () => {
    const { wallet, id } = await operator();
    await pool.query('INSERT INTO user_achievements (user_id, achievement_id, status, progress) SELECT $1, id, \'completed\', 100 FROM achievements WHERE achievement_id = \'example_first\'', [id]);
    const broken = { execute: (sql: string, params?: unknown[]) => (sql.includes('user_achievements') ? Promise.reject(new Error('x')) : db.execute(sql, params)) };
    expect(await profile(wallet, broken)).toMatchObject({ badges: null, currentStreak: 0 });
    expect(await profile(wallet)).toMatchObject({ badges: ['First reading'] });
  });
});
