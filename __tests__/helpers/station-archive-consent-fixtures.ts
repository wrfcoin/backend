/** Invented stations, wallets and notices for the archive consent tests. */
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import {
  ALL_HOLDS_SQL, ALL_LATEST_CONSENTS_SQL, INSERT_CONSENT_SQL, INSERT_HOLD_SQL, LATEST_CONSENT_SQL, LATEST_HOLD_SQL, buildStationArchiveConsentMessage, noticeKindOf, noticeSha256,
  type ChainStation, type ConsentFields, type ConsentPool, type NoticeRules,
} from '../../server/services/station-archive-consent';

import { POSITION_SQL } from '../../server/services/station-public-position';

export const CHAIN = { chainId: '4242', networkId: 'fixture' };
export const PHONE = `mob-${'0123456789abcdef'.repeat(2)}`;
export const WEBSITE = 'pws-0123456789abcdef';
export const OTHER = 'pws-fedcba9876543210';
export const T0 = Date.UTC(2026, 11, 20, 15) / 1000;

const OLD = { phone: ['old phone text'], website: ['old website text'] };
const FINAL = { phone: ['phone text', 'second'], website: ['website text'] };
export const RULES: NoticeRules = { notices: { '1': OLD, '2': FINAL }, current: '2' };

export function wallet(n: number) {
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, n)]);
  const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const pubkey = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const address = `0x${createHash('sha3-256').update(Buffer.from(pubkey, 'hex')).digest('hex').slice(0, 40)}`;
  return { pubkey, address, sign: (message: Buffer) => sign(null, message, key).toString('hex') };
}
export type Wallet = ReturnType<typeof wallet>;
export const ALICE = wallet(1);
export const BOB = wallet(2);

/** The body a device sends. `signed` changes what is signed; `sent` changes only what is sent. */
export function answer(by: Wallet, stationId: string, change: Partial<ConsentFields> = {}, sent: Record<string, unknown> = {}) {
  const kind = noticeKindOf(stationId) ?? 'website';
  const version = change.noticeVersion ?? RULES.current;
  const f: ConsentFields = {
    ...CHAIN, stationId, ownerAddress: by.address, answer: 'yes', noticeKind: kind, noticeVersion: version,
    noticeSha256: noticeSha256(RULES.notices[version]?.[kind] ?? []), counter: 1, expiresAt: T0 + 300, ...change,
  };
  return {
    answer: f.answer, noticeKind: f.noticeKind, noticeVersion: f.noticeVersion, noticeSha256: f.noticeSha256,
    counter: f.counter, expiresAt: f.expiresAt, ownerPubkey: by.pubkey, signature: by.sign(buildStationArchiveConsentMessage(f)), ...sent,
  };
}

const KEYS = ['station_id', 'counter', 'chain_id', 'network_id', 'owner_address', 'owner_pubkey', 'answer', 'notice_kind',
  'notice_version', 'notice_sha256', 'expires_at', 'signature', 'received_at', 'owner_nonce'];

/** The table's behaviour for the three statements the service uses; the real SQL is covered by the Postgres suite. */
export class MemoryPool implements ConsentPool {
  rows: Record<string, any>[] = [];
  holds: { station_id: string; placed_at: number }[] = [];
  stations: string[] = [PHONE, WEBSITE, OTHER];
  /** Station id -> on the 0.1 degree grid? `checkedAt` null = checked just now, whatever the test's clock says. */
  positions: Record<string, { onGrid: boolean; checkedAt: number | null }> = Object.fromEntries(
    [PHONE, WEBSITE, OTHER].map((id) => [id, { onGrid: true, checkedAt: null }]));
  positionsDown = false;
  down = false;
  query = async (sql: string, params: any[] = []) => {
    if (this.down) throw new Error(`connect failed for ${PHONE} ${ALICE.address}`);
    const latest = (id: string) => this.rows.filter((r) => r.station_id === id).sort((a, b) => b.counter - a.counter)[0];
    if (sql === POSITION_SQL) {
      if (this.positionsDown) throw new Error(`relation is missing for ${PHONE}`);
      const p = this.positions[params[0]];
      return { rows: p ? [{ on_grid: p.onGrid, checked_at: String(p.checkedAt ?? 9_999_999_999) }] : [] };
    }
    if (sql === LATEST_CONSENT_SQL) return { rows: [latest(params[0])].filter(Boolean) };
    if (sql === ALL_LATEST_CONSENTS_SQL) return { rows: [...new Set(this.rows.map((r) => r.station_id))].map(latest) };
    if (sql === INSERT_CONSENT_SQL) {
      if (params[1] !== (latest(params[0])?.counter ?? 0) + 1) return { rows: [] };
      this.rows.push(Object.fromEntries(KEYS.map((key, i) => [key, params[i]])));
      return { rows: [{ counter: params[1] }] };
    }
    if (sql === INSERT_HOLD_SQL) { this.holds.push({ station_id: params[0], placed_at: params[1] }); return { rows: [] }; }
    const newest = (id: string) => Math.max(...this.holds.filter((h) => h.station_id === id).map((h) => h.placed_at));
    if (sql === LATEST_HOLD_SQL) return { rows: [{ placed_at: this.holds.some((h) => h.station_id === params[0]) ? newest(params[0]) : null }] };
    if (sql === ALL_HOLDS_SQL) return { rows: [...new Set(this.holds.map((h) => h.station_id))].map((id) => ({ station_id: id, placed_at: newest(id) })) };
    if (sql.includes('FROM weather_stations')) return { rows: this.stations.map((station_id) => ({ station_id })).filter((r) => aliasOf(r.station_id) === params[0]) };
    throw new Error('unexpected statement');
  };
}
export const aliasOf = (id: string) => `st_${createHash('sha256').update(`wrfcoin-station-alias-v1:${id}`).digest('hex').slice(0, 12)}`;

export class FakeChain {
  down = false;
  reads = 0;
  stations: Record<string, ChainStation> = {
    [PHONE]: { ownerAddress: ALICE.address, ownerNonce: 0, inGoodStanding: true, registeredOnce: true },
    [WEBSITE]: { ownerAddress: ALICE.address, ownerNonce: 0, inGoodStanding: true, registeredOnce: true },
    [OTHER]: { ownerAddress: BOB.address, ownerNonce: 0, inGoodStanding: true, registeredOnce: true },
  };
  read = async (id: string) => {
    this.reads += 1;
    if (this.down) throw new Error(`no answer for ${id}`);
    return this.stations[id] ?? null;
  };
}
