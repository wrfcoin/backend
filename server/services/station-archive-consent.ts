/**
 * A station owner's yes or no to the permanent public weather archive.
 *
 * The owner's device signs one message per answer with the wallet key that owns the station. Answers are kept in
 * `station_archive_consents`, one row per answer, never changed. The archive job uses only the latest answer of each
 * station, and `approvalsForDay` checks everything again before each run: signature, notice, and the chain's current
 * owner and station state. Anything that cannot be checked stops the run; it is never read as a yes.
 *
 * The message binds a purpose label, chain id, network id, station id, owner address, the answer, the notice kind,
 * version and SHA-256 of the exact text shown, a counter and an expiry. The counter must be exactly one above the
 * station's last answer, so an old yes cannot be sent again after a stop, and no answer can use up the numbers.
 *
 * An operator can also stop a station by hand (`placeHold`), which only ever takes days out. Nobody but the owner can say
 * yes, and only a new yes, signed after the hold, ends it.
 *
 * Nothing here logs. Refusals carry a fixed code and text, never a station id or an address.
 */
import { readPositionCheck, type PositionCheck } from './station-public-position.js';
import { createHash } from 'node:crypto';
import { isChainAddress } from '../../shared/mobile-station-messages.js';
import { verifyEd25519SignatureBytes } from '../routes/wallet-auth-service.js';
import { stationAlias } from '../utils/station-alias.js';
import { ownerAddressFromPubkey, type WebsiteStationChain } from './website-station-chain-registration.js';

export const STATION_ARCHIVE_CONSENT_DOMAIN = 'wrfcoin_station_archive_consent_v1';
/** The longest a signed answer may wait before it is sent. */
export const CONSENT_MAX_VALIDITY_SECONDS = 600;
export const APPROVALS_SCHEMA = 'wrfcoin-station-day-approvals/v1';
export const DRAFT_NOTICE = 'draft';

export type NoticeKind = 'phone' | 'website';
export type Answer = 'yes' | 'no';
export type NoticeSet = Readonly<Record<NoticeKind, readonly string[]>>;

const PERMANENT = 'If you say yes, your station\'s daily readings go into a public archive that anyone can copy, and a copy can never be taken back.';
const CODE = 'Each file shows a station code, not your name. People can still link that code to you.';
const AREA = 'The readings can also be matched to the public station history, which shows the area your station is in to within 0.1 degree (about 11 km, or 7 miles).';
const CHOICE = 'Nothing is archived unless you tell us yes; you can say no, or stop later, but stopping only keeps out new days.';

/**
 * The notice texts by version. A change in wording is a new version, and only a yes to the current version counts.
 * Never remove a version that owners have seen: a stop may be signed with it.
 * Version 1 is the text the project owner approved on 2026-12-22. New wording that is not approved yet goes in as `draft`,
 * which is never accepted outside tests.
 */
export const NOTICES: Readonly<Record<string, NoticeSet>> = {
  '1': {
    phone: [PERMANENT, `${CODE} For a phone station, anyone who knows your wallet address can work out the code.`, AREA, CHOICE],
    website: [PERMANENT, CODE, AREA, CHOICE],
  },
};
export const CURRENT_NOTICE_VERSION = '1';

export interface NoticeRules {
  notices: Readonly<Record<string, NoticeSet>>;
  current: string;
  /** Tests only. There is deliberately no setting for it. */
  allowDraft?: boolean;
}
export const DEFAULT_NOTICE_RULES: NoticeRules = { notices: NOTICES, current: CURRENT_NOTICE_VERSION };

export function noticeReady(rules: NoticeRules): boolean {
  return rules.current in rules.notices && (rules.current !== DRAFT_NOTICE || rules.allowDraft === true);
}

/** SHA-256 over the paragraphs as shown, joined by one empty line. */
export function noticeSha256(paragraphs: readonly string[]): string {
  return createHash('sha256').update(paragraphs.join('\n\n'), 'utf8').digest('hex');
}

/** Only the two id forms the apps create today can join the archive. */
export function noticeKindOf(stationId: string): NoticeKind | null {
  if (/^mob-[0-9a-f]{32}$/.test(stationId)) return 'phone';
  return /^pws-[0-9a-f]{16}$/.test(stationId) ? 'website' : null;
}

export interface ConsentFields {
  chainId: string;
  networkId: string;
  stationId: string;
  ownerAddress: string;
  answer: Answer;
  noticeKind: NoticeKind;
  noticeVersion: string;
  noticeSha256: string;
  counter: number;
  /** Unix seconds. */
  expiresAt: number;
}

/** `lv(x)` = u32le(byte length) || utf8 bytes, the framing of every other station message. */
function lv(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length, 0);
  return Buffer.concat([length, bytes]);
}

function u64le(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value), 0);
  return out;
}

/**
 *   "wrfcoin_station_archive_consent_v1" || lv(chain_id) || lv(network_id) || lv(station_id) || lv(owner_address)
 *   || lv(answer) || lv(notice_kind) || lv(notice_version) || lv(notice_sha256_hex) || u64le(counter) || u64le(expires_at)
 */
export function buildStationArchiveConsentMessage(f: ConsentFields): Buffer {
  return Buffer.concat([
    Buffer.from(STATION_ARCHIVE_CONSENT_DOMAIN, 'utf8'),
    ...[f.chainId, f.networkId, f.stationId, f.ownerAddress, f.answer, f.noticeKind, f.noticeVersion, f.noticeSha256].map(lv),
    u64le(f.counter),
    u64le(f.expiresAt),
  ]);
}

export interface ConsentRecord extends ConsentFields {
  ownerPubkey: string;
  signature: string;
  /** Unix seconds, set by the server. */
  receivedAt: number;
  /** The station's ownership counter on chain when a yes arrived. Null for a stop. */
  ownerNonce: number | null;
}

export type Refusal = { status: number; code: string; message: string };
const refuse = (status: number, code: string, message: string): Refusal => ({ status, code, message });
export const isRefusal = (value: unknown): value is Refusal =>
  typeof value === 'object' && value !== null && 'code' in value && 'status' in value;

const wholeNumber = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Everything that can be checked from the record alone. Used when an answer arrives and again before each run. */
export function checkConsentRecord(record: ConsentRecord, chain: WebsiteStationChain, rules: NoticeRules): Refusal | null {
  if (record.chainId !== chain.chainId || record.networkId !== chain.networkId) {
    return refuse(400, 'WRONG_CHAIN', 'This answer was signed for another chain.');
  }
  const kind = noticeKindOf(record.stationId);
  if (!kind) return refuse(409, 'STATION_NEEDS_NEW_ID', 'This station needs a new ID before it can join the archive.');
  if ((record.answer !== 'yes' && record.answer !== 'no') || !wholeNumber(record.counter) || !wholeNumber(record.expiresAt)
    || !isChainAddress(record.ownerAddress)) {
    return refuse(400, 'INVALID_ANSWER', 'The answer is malformed.');
  }
  if (record.answer === 'yes' && !noticeReady(rules)) return refuse(503, 'NOTICE_NOT_FINAL', 'The archive notice is not final yet.');
  // A stop is accepted for any final notice we ever showed, whatever the current one is: it adds nothing public.
  const known = Object.prototype.hasOwnProperty.call(rules.notices, record.noticeVersion);
  const usable = record.answer === 'yes' ? record.noticeVersion === rules.current
    : known && (record.noticeVersion !== DRAFT_NOTICE || rules.allowDraft === true);
  if (!usable) return refuse(409, 'NOTICE_CHANGED', 'The notice has changed. Please read it again.');
  if (record.noticeKind !== kind || record.noticeSha256 !== noticeSha256(rules.notices[record.noticeVersion][kind])) {
    return refuse(409, 'NOTICE_CHANGED', 'The notice has changed. Please read it again.');
  }
  if (record.expiresAt <= record.receivedAt || record.expiresAt > record.receivedAt + CONSENT_MAX_VALIDITY_SECONDS) {
    return refuse(400, 'ANSWER_EXPIRED', 'This answer has expired. Please sign it again.');
  }
  if (!/^[0-9a-f]{64}$/.test(record.ownerPubkey) || ownerAddressFromPubkey(record.ownerPubkey) !== record.ownerAddress
    || !verifyEd25519SignatureBytes(record.ownerPubkey, record.signature, buildStationArchiveConsentMessage(record))) {
    return refuse(400, 'SIGNATURE_INVALID', 'The signature does not match this answer.');
  }
  return null;
}

/** What the chain says now. `null` = the station is not registered. A read that fails must throw. */
export interface ChainStation {
  ownerAddress: string;
  /**
   * Goes up by one with every transfer, recovery or other owner action, and never down. The same number as before means
   * the station never changed hands in between, not even there and back.
   */
  ownerNonce: number;
  /** Active, not frozen, not deactivated by its owner, and no ownership recovery pending. */
  inGoodStanding: boolean;
  /**
   * The chain can show that this station was registered exactly once, so its record of today is its whole history. False =
   * not known: an older registration, which stays in the chain for good, may hold a finer position.
   */
  registeredOnce: boolean;
}
export type ReadChainStation = (stationId: string) => Promise<ChainStation | null>;

export interface ConsentPool {
  query: (sql: string, params?: unknown[]) => Promise<{ rows?: any[] }>;
}

const COLUMNS = `station_id, counter, chain_id, network_id, owner_address, owner_pubkey, answer, notice_kind,
  notice_version, notice_sha256, expires_at, signature, received_at, owner_nonce`;
export const LATEST_CONSENT_SQL = `SELECT ${COLUMNS} FROM station_archive_consents
  WHERE station_id = $1 ORDER BY counter DESC LIMIT 1`;
export const ALL_LATEST_CONSENTS_SQL = `SELECT DISTINCT ON (station_id) ${COLUMNS} FROM station_archive_consents
  ORDER BY station_id, counter DESC`;
export const INSERT_HOLD_SQL = 'INSERT INTO station_archive_holds (station_id, placed_at) VALUES ($1, $2::bigint)';
export const LATEST_HOLD_SQL = 'SELECT MAX(placed_at) AS placed_at FROM station_archive_holds WHERE station_id = $1';
export const ALL_HOLDS_SQL = 'SELECT station_id, MAX(placed_at) AS placed_at FROM station_archive_holds GROUP BY station_id';
/** Stores the answer only if its counter is the next one. The primary key settles two answers sent at once. */
export const INSERT_CONSENT_SQL = `INSERT INTO station_archive_consents (${COLUMNS})
  SELECT $1, $2::bigint, $3, $4, $5, $6, $7, $8, $9, $10, $11::bigint, $12, $13::bigint, $14::bigint
  WHERE $2::bigint = (SELECT COALESCE(MAX(counter), 0) + 1 FROM station_archive_consents WHERE station_id = $1)
  ON CONFLICT (station_id, counter) DO NOTHING RETURNING counter`;

function recordOf(row: any): ConsentRecord {
  return {
    stationId: row.station_id, counter: Number(row.counter), chainId: row.chain_id, networkId: row.network_id,
    ownerAddress: row.owner_address, ownerPubkey: row.owner_pubkey, answer: row.answer, noticeKind: row.notice_kind,
    noticeVersion: row.notice_version, noticeSha256: row.notice_sha256, expiresAt: Number(row.expires_at),
    signature: row.signature, receivedAt: Number(row.received_at),
    ownerNonce: row.owner_nonce === null ? null : Number(row.owner_nonce),
  };
}

export async function latestConsent(pool: ConsentPool, stationId: string): Promise<ConsentRecord | null> {
  const row = (await pool.query(LATEST_CONSENT_SQL, [stationId])).rows?.[0];
  return row ? recordOf(row) : null;
}

/** Stop a station by hand, for example when its owner lost the key and cannot sign. */
export async function placeHold(pool: ConsentPool, stationId: string, now: number): Promise<void> {
  await pool.query(INSERT_HOLD_SQL, [stationId, now]);
}

/** When the station was last stopped by hand, or null. */
export async function latestHold(pool: ConsentPool, stationId: string): Promise<number | null> {
  const placedAt = (await pool.query(LATEST_HOLD_SQL, [stationId])).rows?.[0]?.placed_at ?? null;
  return placedAt === null ? null : Number(placedAt);
}

export const isHeld = (record: ConsentRecord, placedAt: number | null | undefined): boolean =>
  placedAt !== null && placedAt !== undefined && record.receivedAt <= placedAt;

export interface ConsentDeps {
  pool: ConsentPool;
  chain: WebsiteStationChain;
  readChainStation: ReadChainStation;
  /** Unix seconds. */
  now: () => number;
  rules?: NoticeRules;
}

export const positionOf = (deps: Pick<ConsentDeps, 'pool' | 'now'>, stationId: string): Promise<PositionCheck> =>
  readPositionCheck((sql, params) => deps.pool.query(sql, params), stationId, deps.now());

/** Why the station itself cannot join the archive now, in words for its owner. Null = it can. */
export function whyNoYes(station: ChainStation | null, position: PositionCheck): Refusal | null {
  if (!station) return refuse(503, 'CHAIN_UNAVAILABLE', 'This station cannot be checked right now. Please try again later.');
  if (!station.inGoodStanding) return refuse(409, 'STATION_NOT_ACTIVE', 'This station is not active right now, so it cannot join the archive.');
  if (position === 'finer') {
    return refuse(409, 'POSITION_TOO_EXACT', 'The chain holds a more exact position than 0.1 degree, or an elevation, for this station, so it cannot join the archive.');
  }
  if (position !== 'on-grid') {
    return refuse(503, 'POSITION_NOT_CHECKED', 'We have not been able to check how exact this station\'s public position is, so it cannot join the archive yet. Please try again later.');
  }
  if (!station.registeredOnce) {
    return refuse(409, 'HISTORY_NOT_CHECKED', 'We have not checked whether the chain\'s history holds an older, more exact position of this station, so it cannot join the archive yet.');
  }
  return null;
}

/** Check and store one signed answer. The station id comes from the server's own lookup, never from the body. */
export async function submitConsent(deps: ConsentDeps, stationId: string, body: unknown): Promise<ConsentRecord | Refusal> {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const keys = ['answer', 'noticeKind', 'noticeVersion', 'noticeSha256', 'counter', 'expiresAt', 'ownerPubkey', 'signature'];
  if (Object.keys(b).length !== keys.length || keys.some((key) => !(key in b))
    || !wholeNumber(b.counter) || !wholeNumber(b.expiresAt)
    || keys.some((key) => key !== 'counter' && key !== 'expiresAt' && typeof b[key] !== 'string')
    || !/^[0-9a-f]{64}$/.test(b.ownerPubkey as string) || !/^[0-9a-f]{128}$/.test(b.signature as string)) {
    return refuse(400, 'INVALID_ANSWER', 'The answer is malformed.');
  }
  const record: ConsentRecord = {
    ...deps.chain, stationId, ownerAddress: ownerAddressFromPubkey(b.ownerPubkey as string),
    answer: b.answer as Answer, noticeKind: b.noticeKind as NoticeKind, noticeVersion: b.noticeVersion as string,
    noticeSha256: b.noticeSha256 as string, counter: b.counter, expiresAt: b.expiresAt,
    ownerPubkey: b.ownerPubkey as string, signature: b.signature as string, receivedAt: deps.now(),
    ownerNonce: null,
  };
  const bad = checkConsentRecord(record, deps.chain, deps.rules ?? DEFAULT_NOTICE_RULES);
  if (bad) return bad;

  const last = await latestConsent(deps.pool, stationId);
  if (record.counter !== (last?.counter ?? 0) + 1) {
    return refuse(409, 'ANSWER_OUT_OF_DATE', 'A newer answer is already stored. Please load the page again.');
  }
  // Whoever gave the last answer may always take it back, even while the chain cannot be read.
  if (record.answer === 'yes' || last?.ownerAddress !== record.ownerAddress) {
    let station: ChainStation | null;
    try {
      station = await deps.readChainStation(stationId);
    } catch {
      return refuse(503, 'CHAIN_UNAVAILABLE', 'The station owner cannot be checked right now. Please try again later.');
    }
    if (station?.ownerAddress !== record.ownerAddress) {
      return refuse(403, 'NOT_THE_OWNER', 'Only the wallet that owns this station can answer.');
    }
    if (record.answer === 'yes') {
      const why = whyNoYes(station, await positionOf(deps, stationId));
      if (why) return why;
      record.ownerNonce = station.ownerNonce;
    }
  }
  const stored = await deps.pool.query(INSERT_CONSENT_SQL, [
    record.stationId, record.counter, record.chainId, record.networkId, record.ownerAddress, record.ownerPubkey,
    record.answer, record.noticeKind, record.noticeVersion, record.noticeSha256, record.expiresAt, record.signature,
    record.receivedAt, record.ownerNonce,
  ]);
  return stored.rows?.length === 1 ? record
    : refuse(409, 'ANSWER_OUT_OF_DATE', 'A newer answer is already stored. Please load the page again.');
}

/** The first full UTC day after the yes, YYYY-MM-DD. Earlier days are never archived. */
export function firstArchivedDay(receivedAt: number): string {
  return new Date((Math.floor(receivedAt / 86_400) + 1) * 86_400_000).toISOString().slice(0, 10);
}

export interface Approvals {
  approvals: { schema: string; stations: { alias: string; id: string }[] };
  /** How many stations were left out, by reason. No ids. */
  leftOut: Record<string, number>;
}

/**
 * The stations whose owner's yes covers `day`, checked again from scratch. Throws if the chain or the table cannot be
 * read: then nothing may be archived. A row that fails its checks leaves that station out.
 *
 * Only yesterday (UTC) has a list. A missed day stays out of the archive: a late run could no longer be sure of
 * everything that was true on that day. A yes also ends when the station's ownership counter has moved since, so days
 * that belonged to somebody else are never published, even if the station came back to the same owner.
 */
export async function approvalsForDay(deps: ConsentDeps, day: string): Promise<Approvals> {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))
    || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) throw new Error('bad day');
  if (day !== new Date((deps.now() - 86_400) * 1000).toISOString().slice(0, 10)) throw new Error('only yesterday can be archived');
  const rules = deps.rules ?? DEFAULT_NOTICE_RULES;
  if (!noticeReady(rules)) throw new Error('the archive notice is not final');
  const stations: { alias: string; id: string }[] = [];
  const leftOut: Record<string, number> = {};
  const skip = (reason: string) => { leftOut[reason] = (leftOut[reason] ?? 0) + 1; };
  const { rows } = await deps.pool.query(ALL_LATEST_CONSENTS_SQL);
  const holds = (await deps.pool.query(ALL_HOLDS_SQL)).rows;
  if (!Array.isArray(rows) || !Array.isArray(holds)) throw new Error('the answers cannot be read');
  const heldAt = new Map<string, number>(holds.map((hold) => [hold.station_id, Number(hold.placed_at)]));
  for (const row of rows) {
    const record = recordOf(row);
    // The signature is checked for a no as well, so that a changed answer is counted as damaged, not as a no.
    const bad = checkConsentRecord(record, deps.chain, rules);
    if (bad) { skip(bad.code); continue; }
    if (record.answer !== 'yes') { skip('ANSWER_NO'); continue; }
    if (isHeld(record, heldAt.get(record.stationId))) { skip('STOPPED_BY_HAND'); continue; }
    if (firstArchivedDay(record.receivedAt) > day) { skip('DAY_BEFORE_YES'); continue; }
    const station = await deps.readChainStation(record.stationId);
    if (station?.ownerAddress !== record.ownerAddress) { skip('NOT_THE_OWNER'); continue; }
    if (station.ownerNonce !== record.ownerNonce) { skip('STATION_CHANGED'); continue; }
    const why = whyNoYes(station, await positionOf(deps, record.stationId));
    if (why) { skip(why.code); continue; }
    stations.push({ alias: stationAlias(record.stationId), id: record.stationId });
  }
  stations.sort((a, b) => (a.alias < b.alias ? -1 : 1));
  return { approvals: { schema: APPROVALS_SCHEMA, stations }, leftOut };
}
