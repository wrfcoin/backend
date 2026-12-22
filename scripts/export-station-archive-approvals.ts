/**
 * The private list of stations whose owner's yes covers one day, for storage-providers `archive_station_job.py`.
 *
 *   npx tsx scripts/export-station-archive-approvals.ts --day YYYY-MM-DD --out /private/approved.json
 *
 * Run it right before each archive run. Every answer is checked again: signature, current notice, and the chain's
 * owner and station state now. If the database or the chain cannot be read, no file is written and nothing may be
 * archived. The file holds raw station ids: it is created 0600, never overwrites, and must be deleted after the run.
 * Output is counts only.
 *
 * Environment: DATABASE_URL, WRFCOIN_CHAIN_ID, WRFCOIN_NETWORK_ID and the backend's core4 Reader settings.
 * Exit codes: 0 = written (possibly with no station); 1 = nothing written.
 */
import postgres from 'postgres';
import { exportApprovals } from '../server/services/station-archive-approvals-export.js';
import { readChainStation } from '../server/services/station-archive-chain.js';
import { resolveWebsiteStationChain } from '../server/services/website-station-chain-registration.js';

async function main(argv: string[]): Promise<number> {
  const say = (line: string) => console.log(line);
  const [dayFlag, day, outFlag, out, ...rest] = argv;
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
  () => { console.log('FAIL no list was written'); process.exitCode = 1; },
);
