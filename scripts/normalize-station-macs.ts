/**
 * One-off: put every stored station MAC in the one checked form
 * (server/services/station-mac-normalization.ts explains what changes).
 *
 * DRY-RUN BY DEFAULT. Nothing is written without --apply. Run it (dry run
 * first) before WEBSITE_STATION_AUTO_REGISTRATION_ENABLED is set to true.
 *
 * Environment: DATABASE_URL (postgres connection string).
 *
 * Usage:
 *   npx tsx scripts/normalize-station-macs.ts           # dry run: counts and station ids
 *   npx tsx scripts/normalize-station-macs.ts --apply   # write
 *
 * Output carries station ids and counts only, never a MAC.
 * Exit codes: 0 = done; 1 = usage or connection error.
 */
import pg from 'pg';
import { runStationMacNormalization } from '../server/services/station-mac-normalization.js';

async function main(): Promise<number> {
  const apply = process.argv.includes('--apply');
  const unknown = process.argv.slice(2).filter((a) => a !== '--apply');
  if (unknown.length > 0) {
    console.error('usage: normalize-station-macs.ts [--apply]');
    return 1;
  }
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set');
    return 1;
  }
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const client = await pool.connect();
  try {
    const { plan, rewritten, setAside } = await runStationMacNormalization(client, { apply });
    console.log(`${apply ? 'APPLIED' : 'DRY RUN'}: ${plan.rewrite.length} to rewrite, ${plan.setAside.length} not a MAC `
      + `(moved to mac_invalid), ${plan.unchanged} unchanged`);
    if (plan.setAside.length > 0) console.log(`not a MAC: ${plan.setAside.map((r) => r.stationId).join(', ')}`);
    if (plan.locked.length > 0) {
      console.log(`not a MAC, LEFT UNCHANGED (claimed or on chain; needs a person): ${plan.locked.join(', ')}`);
    }
    for (const ids of plan.sharedDevices) console.log(`one device, several stations (look at these): ${ids.join(', ')}`);
    if (apply) console.log(`written: ${rewritten} rewritten, ${setAside} moved`);
    return 0;
  } finally {
    client.release();
    await pool.end();
  }
}

main().then((code) => process.exit(code), (error) => {
  console.error('failed:', (error as { code?: string })?.code ?? 'error');
  process.exit(1);
});
