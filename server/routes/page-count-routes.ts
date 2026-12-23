/**
 * Private page counts: how often each public page is opened per day, for the operator only.
 *
 *   POST /api/page-counts      the body is one word from PAGES, as plain text; 204, or 400 for anything else
 *
 * The number for (UTC day, page) goes up by one. Nothing about the visitor is read, stored or logged: no
 * address, header, cookie, account or time. The word is in the body because access logs keep web addresses.
 * The entrypoint reads the body as plain text (64 bytes at most) ahead of the JSON parser, so no parser error
 * can quote it. The operator reads the numbers in GET /api/admin/usage-counts.
 *
 * Openings, not people: one person can add many, and so can a program. OFF (404) unless
 * PAGE_COUNTS_ENABLED=true; needs migration 0058.
 */
import express from 'express';

export const pageCountsEnabled = () => process.env.PAGE_COUNTS_ENABLED === 'true';

/** The only words that are ever stored. The website's list (src/services/pageCounts.ts) must be a part of this one. */
export const PAGES: ReadonlySet<string> = new Set([
  'home', 'mainnet', 'downloads', 'legal', 'get-started', 'onboarding', 'wallet', 'wallet-passkey', 'connect-station', 'earn',
  'explore', 'explore-item', 'search', 'map', 'coverage', 'station', 'nodes', 'status', 'proof', 'faucet-grants',
  'forecast', 'forecast-new', 'forecast-check', 'forecast-skill', 'forecast-daily-high', 'forecasters', 'forecaster',
  'competitions', 'challenges', 'duels', 'leaderboard', 'contributor', 'governance', 'useful-work',
  // Steps of connecting a station: how many reached each one that day.
  'connect-step-wallet', 'connect-step-keys', 'connect-step-done',
]);
export const RETENTION_DAYS = 400;
/** Most counts written in one minute, in total. More than that is a program, not people. */
export const MAX_PER_MINUTE = 600;

type Execute = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
export interface PageCountDeps { execute?: Execute; now?: () => number }

export function createPageCountRouter(deps: PageCountDeps = {}): express.Router {
  const router = express.Router();
  const now = deps.now ?? Date.now;
  const execute: Execute = deps.execute ?? (async (sql, params) => ((await import('../../database/index.js')).executeQuery as Execute)(sql, params));
  let minute = -1;
  let written = 0;

  router.post('/', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!pageCountsEnabled()) return res.status(404).end();
    if (typeof req.body !== 'string' || !PAGES.has(req.body)) return res.status(400).end();
    const at = now();
    if (Math.floor(at / 60_000) !== minute) { minute = Math.floor(at / 60_000); written = 0; }
    if (written >= MAX_PER_MINUTE) return res.status(204).end();
    written++;
    try {
      const today = new Date(at).toISOString().slice(0, 10);
      const { rows } = await execute(`INSERT INTO page_counts (day, page) VALUES ($1::date, $2)
        ON CONFLICT (day, page) DO UPDATE SET opens = page_counts.opens + 1 RETURNING opens`, [today, req.body]);
      // The first opening of a page on a day also clears what is too old.
      if (Number(rows[0]?.opens) === 1) await execute('DELETE FROM page_counts WHERE day < $1::date - $2::int', [today, RETENTION_DAYS]);
      return res.status(204).end();
    } catch {
      return res.status(503).end();
    }
  });
  return router;
}

export default createPageCountRouter();
