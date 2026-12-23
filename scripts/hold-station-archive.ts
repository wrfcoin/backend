/**
 * Stop archiving one station by hand, for example when its owner lost the key and cannot sign a stop.
 *
 *   npx tsx scripts/hold-station-archive.ts --station st_<12 hex>
 *
 * It takes effect with the next archive run. Days already archived stay public. There is no command to undo it: only
 * the owner can start again, with a new signed yes. Prints the public alias only, never the station id.
 *
 * Environment: DATABASE_URL. Exit codes: 0 = stopped; 1 = nothing changed.
 */
import postgres from 'postgres';
import { holdByAlias } from '../server/services/station-archive-approvals-export.js';

async function main(argv: string[]): Promise<number> {
  const say = (line: string) => console.log(line);
  if (argv.length !== 2 || argv[0] !== '--station' || !process.env.DATABASE_URL) {
    say('usage: --station st_<12 hex>, with DATABASE_URL set');
    return 1;
  }
  const sql = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 10, onnotice: () => {} });
  try {
    const pool = { query: async (text: string, params: unknown[] = []) => ({ rows: [...await sql.unsafe(text, params as any[])] }) };
    return await holdByAlias(pool, argv[1], Math.floor(Date.now() / 1000), say);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  () => { console.log('FAIL nothing was changed'); process.exitCode = 1; },
);
