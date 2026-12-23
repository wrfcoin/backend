/**
 * The migration tool never runs a file that is not in drizzle/migrations/meta/_journal.json, and it skips one whose
 * time is not later than the newest already applied. Neither gives an error. So when two branches add a migration,
 * the one merged second must renew its entry: next idx, later time. No database needed.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { expect, test } from '@jest/globals';

const DIR = 'drizzle/migrations';
const entries: Array<{ idx: number; when: number; tag: string }> = JSON.parse(readFileSync(`${DIR}/meta/_journal.json`, 'utf8')).entries;

test('every migration file is in the journal once, and every entry has its file', () => {
  expect(entries.map(e => `${e.tag}.sql`).sort()).toEqual(readdirSync(DIR).filter(f => f.endsWith('.sql')).sort());
});

test('idx counts up from 0, and every time is later than all before it', () => {
  expect(entries.map(e => e.idx)).toEqual(entries.map((_, i) => i));
  const wouldBeSkipped = entries.filter((e, i) => i > 0 && !(e.when > Math.max(...entries.slice(0, i).map(x => x.when))));
  // 0017 has been like this since before the first public release. With a new time, databases that have it
  // would run it again. The testnet's database has its table (checked 2026-12-23), so it was not skipped there.
  expect(wouldBeSkipped.map(e => e.tag)).toEqual(['0017_reference_scores']);
});
