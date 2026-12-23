/** The operator's two steps: the private list for one archive run, and stopping a station by hand (scripts/). */
import { writeFileSync } from 'node:fs';
import { resolveStationAlias } from '../utils/station-alias.js';
import { approvalsForDay, placeHold, type ConsentDeps, type ConsentPool } from './station-archive-consent.js';

/** `out` is a new file, or `-` for standard output, so that the list never has to be on a disk. */
export async function exportApprovals(
  deps: ConsentDeps, day: string, out: string, say: (line: string) => void,
  print: (text: string) => void = (text) => { process.stdout.write(text); },
): Promise<number> {
  try {
    const { approvals, leftOut } = await approvalsForDay(deps, day);
    const list = `${JSON.stringify(approvals)}\n`;
    if (out === '-') print(list);
    else writeFileSync(out, list, { mode: 0o600, flag: 'wx' });
    say(`OK ${approvals.stations.length} stations approved for ${day}`);
    for (const [reason, count] of Object.entries(leftOut).sort()) say(`left out: ${count} ${reason}`);
    return 0;
  } catch {
    // Driver and node messages can hold ids and addresses, so none is shown.
    say('FAIL no list was written: the day, the output file, the database, the chain or the notice is not usable');
    return 1;
  }
}

export async function holdByAlias(pool: ConsentPool, alias: string, now: number, say: (line: string) => void): Promise<number> {
  try {
    const found = await resolveStationAlias(async (sql: string, params: unknown[]) => (await pool.query(sql, params)).rows ?? [], alias);
    if (found.status === 'found') {
      await placeHold(pool, found.stationId as string, now);
      say(`OK ${alias} is stopped from the next archive run. Days already archived stay public.`);
      return 0;
    }
  } catch { /* the reason may hold an id */ }
  say('FAIL nothing was changed: unknown station, or the database is not usable');
  return 1;
}
