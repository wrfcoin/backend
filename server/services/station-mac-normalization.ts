/**
 * One-off normalization of stored station MACs (weather_stations.metadata.mac).
 *
 * New registrations store a MAC in one form ('aa:bb:cc:dd:ee:ff', see
 * server/utils/device-mac.ts) and refuse anything that is not 12 hex digits.
 * Rows written before that keep whatever was typed. This plans and applies:
 *
 *  - a value that is 12 hex digits once ':', '-', '.' and spaces are removed
 *    (the separators the collector roster has always accepted) is rewritten to
 *    the stored form, so the device keeps working everywhere;
 *  - any other non-blank string (a 13th character, a letter past 'f', too
 *    short) is moved to metadata.mac_invalid: it is not a device, so it holds
 *    nothing and is never exported or claimed. The owner can register the MAC
 *    again;
 *  - EXCEPT on a station that has a website device claim or is on chain
 *    through the website path: such a value is left exactly as it is and the
 *    station is reported (`locked`) for a person to look at. Its owner restores
 *    it by registering the device again: the device its claim names, or (on
 *    chain without a claim) the device the legacy value matched before MACs
 *    were checked. Any other device change stays refused (fail closed); an
 *    expired claim is released first only when the registrar holds nothing
 *    for the station (releaseStaleStationClaim);
 *  - blank and non-string values are left alone (the code already ignores them).
 *
 * Every write is fenced on the value that was read. Nothing else in the row
 * changes. Output carries station ids and counts only, never a MAC.
 *
 * Run by hand with scripts/normalize-station-macs.ts (dry run unless --apply),
 * before WEBSITE_STATION_AUTO_REGISTRATION_ENABLED is set to true.
 */
import { storedMacText } from '../utils/device-mac.js';

export interface StoredMacRow { stationId: string; mac: unknown }
export interface MacNormalizationPlan {
  /** Rows whose MAC is rewritten to the stored form. */
  rewrite: Array<{ stationId: string; from: string; to: string }>;
  /** Rows whose value is not a MAC: moved to metadata.mac_invalid. */
  setAside: Array<{ stationId: string; from: string }>;
  /** Rows whose value is not a MAC on a claimed or on-chain station: left unchanged, for a person. */
  locked: string[];
  /** Rows already in the stored form, blank, or not a string. */
  unchanged: number;
  /** Station ids that share one device after normalization (for a person to look at; nothing is changed for them). */
  sharedDevices: string[][];
}

/** The legacy reading: ':', '-', '.' and spaces are separators. Used only to rescue rows stored before MACs were checked. */
export const legacyCanonicalMac = storedMacText;

export function planStationMacNormalization(
  rows: readonly StoredMacRow[],
  lockedStations: ReadonlySet<string> = new Set(),
): MacNormalizationPlan {
  const plan: MacNormalizationPlan = { rewrite: [], setAside: [], locked: [], unchanged: 0, sharedDevices: [] };
  const byDevice = new Map<string, string[]>();
  for (const row of rows) {
    if (typeof row.mac !== 'string' || row.mac.trim() === '') { plan.unchanged += 1; continue; }
    const to = legacyCanonicalMac(row.mac);
    if (to === null) {
      if (lockedStations.has(row.stationId)) plan.locked.push(row.stationId);
      else plan.setAside.push({ stationId: row.stationId, from: row.mac });
      continue;
    }
    byDevice.set(to, [...(byDevice.get(to) ?? []), row.stationId]);
    if (to === row.mac) plan.unchanged += 1;
    else plan.rewrite.push({ stationId: row.stationId, from: row.mac, to });
  }
  plan.sharedDevices = [...byDevice.values()].filter((ids) => ids.length > 1);
  return plan;
}

export const SELECT_STORED_MACS_SQL = `SELECT station_id, metadata->'mac' AS mac FROM weather_stations
  WHERE metadata ? 'mac' ORDER BY station_id FOR UPDATE`;
/** $1 station, $2 the stored form, $3 the value read (jsonb text): rewrites only if unchanged since. */
export const REWRITE_STORED_MAC_SQL = `UPDATE weather_stations SET metadata = jsonb_set(metadata, '{mac}', to_jsonb($2::text))
  WHERE station_id = $1 AND metadata->'mac' = $3::jsonb`;
/** $1 station, $2 the value read (jsonb text): moves it to mac_invalid only if unchanged since. */
export const SET_ASIDE_STORED_MAC_SQL = `UPDATE weather_stations
  SET metadata = (metadata - 'mac') || jsonb_build_object('mac_invalid', metadata->'mac')
  WHERE station_id = $1 AND metadata->'mac' = $2::jsonb`;

/**
 * Which of the two protecting tables exist. Each is checked on its own:
 * migration 0045 (on-chain registrations) can be applied before 0048 (claims).
 */
export const CLAIM_TABLES_EXIST_SQL = `SELECT to_regclass('website_station_device_claims') IS NOT NULL AS claims,
  to_regclass('website_station_chain_registrations') IS NOT NULL AS chain`;
/** Stations with a website device claim, among $1. */
export const SELECT_CLAIMED_STATIONS_SQL = `SELECT station_id FROM website_station_device_claims WHERE station_id = ANY($1::text[])`;
/** Stations on chain through the website path, among $1. */
export const SELECT_ON_CHAIN_STATIONS_SQL = `SELECT station_id FROM website_station_chain_registrations
  WHERE status = 'on_chain' AND station_id = ANY($1::text[])`;

export interface MacNormalizationClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
}

/**
 * Plan (and with `apply`, write) in one transaction on `client`. Returns the
 * plan and how many rows each write changed. A dry run rolls back.
 */
export async function runStationMacNormalization(client: MacNormalizationClient, { apply }: { apply: boolean }): Promise<{
  plan: MacNormalizationPlan; rewritten: number; setAside: number;
}> {
  await client.query('BEGIN');
  try {
    const read = await client.query(SELECT_STORED_MACS_SQL);
    const rows = read.rows.map((r) => ({ stationId: String(r.station_id), mac: r.mac }));
    const locked = new Set<string>();
    const tables = (await client.query(CLAIM_TABLES_EXIST_SQL)).rows[0] ?? {};
    const ids = rows.map((r) => r.stationId);
    for (const [present, sql] of [[tables.claims, SELECT_CLAIMED_STATIONS_SQL], [tables.chain, SELECT_ON_CHAIN_STATIONS_SQL]] as const) {
      if (present !== true) continue;
      for (const r of (await client.query(sql, [ids])).rows) locked.add(String(r.station_id));
    }
    const plan = planStationMacNormalization(rows, locked);
    let rewritten = 0;
    let setAside = 0;
    if (apply) {
      for (const r of plan.rewrite) {
        rewritten += (await client.query(REWRITE_STORED_MAC_SQL, [r.stationId, r.to, JSON.stringify(r.from)])).rowCount ?? 0;
      }
      for (const r of plan.setAside) {
        setAside += (await client.query(SET_ASIDE_STORED_MAC_SQL, [r.stationId, JSON.stringify(r.from)])).rowCount ?? 0;
      }
    }
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    return { plan, rewritten, setAside };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}
