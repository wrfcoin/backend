/** The quarantine list hides suites from CI, so it may only get shorter, and may not name files that are gone. */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from '@jest/globals';

const { QUARANTINE } = require('./quarantine.cjs') as { QUARANTINE: Array<{ pattern: string; file: string }> };
const root = path.resolve(__dirname, '..');

it('has at most 12 entries; lower this number when one goes', () => expect(QUARANTINE.length).toBeLessThanOrEqual(12));

it('names files that exist, and hides only the file it names', () => {
  expect(QUARANTINE.filter(e => !existsSync(path.join(root, e.file))).map(e => e.file)).toEqual([]);
  expect(QUARANTINE.filter(e => QUARANTINE.filter(o => new RegExp(o.pattern).test(`/${e.file}`)).length !== 1).map(e => e.file)).toEqual([]);
});
