/**
 * The private list of stations whose owner's yes covers one day, for storage-providers `archive_station_job.py`.
 *
 *   npx tsx scripts/export-station-archive-approvals.ts --day YYYY-MM-DD --out /private/approved.json
 *   npx tsx scripts/export-station-archive-approvals.ts --day YYYY-MM-DD --out -
 *
 * DAY is one of the last 7 finished UTC days. Run it right before each archive run, and never keep a list for later: an
 * owner may have said no since. Every answer is checked again: signature, current notice, and the chain's
 * owner and station state now. If the database or the chain cannot be read, no file is written and nothing may be
 * archived. The list holds raw station ids. A file is created 0600, never overwrites, and must be deleted after the run.
 * With `-` the list goes to standard output and to no disk. Everything else that is said is counts only; with `-` it goes
 * to standard error.
 *
 * Environment: DATABASE_URL, WRFCOIN_CHAIN_ID, WRFCOIN_NETWORK_ID and the backend's core4 Reader settings.
 * Exit codes: 0 = written (possibly with no station); 1 = nothing written.
 */
import postgres from 'postgres';
import { exportApprovals } from '../server/services/station-archive-approvals-export.js';
import { readChainStation } from '../server/services/station-archive-chain.js';
import { resolveWebsiteStationChain } from '../server/services/website-station-chain-registration.js';

async function main(argv: string[]): Promise<number> {
  const [dayFlag, day, outFlag, out, ...rest] = argv;
  const say = (line: string) => (out === '-' ? console.error(line) : console.log(line));
  const chain = resolveWebsiteStationChain();
  if (dayFlag !== '--day' || !day || outFlag !== '--out' || !out || rest.length || !chain || !process.env.DATABASE_URL) {
    say('usage: --day YYYY-MM-DD --out FILE, with DATABASE_URL, WRFCOIN_CHAIN_ID and WRFCOIN_NETWORK_ID set');
    return 1;
  }
  const sql = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 10, onnotice: () => {} });
  try {
    const pool = { query: async (text: string, params: unknown[] = []) => ({ rows: [...await sql.unsafe(text, params as any[])] }) };
    return await exportApprovals({ pool, chain, readChainStation: (id) => readChainStation(id), now: () => Math.floor(Date.now() / 1000) }, day, out, say);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  () => { console.error('FAIL no list was written'); process.exitCode = 1; },
);
