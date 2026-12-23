/** The chain's current owner and state of one station, for the archive consent checks. Never guesses: throws instead. */
import { fetchCore4Json as defaultFetch } from '../../shared/core4-route-client.js';
import { core4ReaderHeaders } from '../utils/core4-reader-credential.js';
import { addressRawHex } from '../routes/station-owner-routes.js';
import type { ChainStation } from './station-archive-consent.js';

type Core4Fetch = (path: string, options?: Record<string, unknown>) => Promise<{ ok: boolean; status: number; payload: any }>;

export async function readChainStation(stationId: string, fetchCore4Json: Core4Fetch = defaultFetch as Core4Fetch): Promise<ChainStation | null> {
  const fail = () => new Error('the chain did not report the station owner'); // no id, no upstream text
  let answer: { ok: boolean; status: number; payload: any };
  try {
    answer = await fetchCore4Json(`/transactions/station/registrations/${encodeURIComponent(stationId)}/owner-ledger`,
      { headers: core4ReaderHeaders({}) });
  } catch {
    throw fail();
  }
  // A 404 is an answer only in the node's own words; a proxy or an older node without this route also says 404.
  if (answer.status === 404 && answer.payload?.ok === false && answer.payload?.error?.code === 'NOT_FOUND') return null;
  const data = answer.ok ? answer.payload?.data ?? answer.payload : null;
  const ledger = data?.owner_ledger;
  const raw = addressRawHex(data?.owner_address);
  const has = (key: string) => Object.prototype.hasOwnProperty.call(ledger, key);
  if (raw === null || data.station_id !== stationId || !ledger || typeof ledger !== 'object' || Array.isArray(ledger) || typeof data.is_active !== 'boolean'
    || !Number.isSafeInteger(ledger.owner_nonce) || ledger.owner_nonce < 0 || typeof ledger.owner_deactivated !== 'boolean' || !has('frozen') || !has('pending_recovery')) throw fail();
  return {
    ownerAddress: `0x${raw}`,
    ownerNonce: ledger.owner_nonce,
    inGoodStanding: data.is_active && !ledger.owner_deactivated && ledger.frozen === null && ledger.pending_recovery === null,
  };
}
