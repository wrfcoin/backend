import { mkdtempSync, readFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  CURRENT_NOTICE_VERSION, DEFAULT_NOTICE_RULES, NOTICES, approvalsForDay, buildStationArchiveConsentMessage, firstArchivedDay,
  noticeKindOf, noticeSha256, submitConsent, type NoticeRules,
} from '../server/services/station-archive-consent';
import { exportApprovals, holdByAlias } from '../server/services/station-archive-approvals-export';
import { readChainStation } from '../server/services/station-archive-chain';
import { UPSERT_POSITIONS_SQL, isOnPublicGrid } from '../server/services/station-public-position';
import { runStationSyncOnce } from '../server/services/chain-station-sync';
import { createStationArchiveConsentRouter } from '../server/routes/station-archive-consent-routes';
import { ALICE, BOB, CHAIN, FakeChain, MemoryPool, OTHER, PHONE, RULES, T0, WEBSITE, aliasOf, answer } from './helpers/station-archive-consent-fixtures';

const DAY = '2026-12-21';
let pool: MemoryPool;
let chain: FakeChain;
let now: number;
const deps = (rules: NoticeRules = RULES) => ({ pool, chain: CHAIN, readChainStation: chain.read, now: () => now, rules });
const submit = (id: string, body: unknown, rules?: NoticeRules) => submitConsent(deps(rules), id, body);
/** Runs the morning after `day`, unless a time is given. */
const forDay = (day: string, rules?: NoticeRules, at = Date.parse(`${day}T00:00:00Z`) / 1000 + 86_400 + 3 * 3600) =>
  approvalsForDay({ ...deps(rules), now: () => at }, day);
const approved = async (day = DAY, rules?: NoticeRules, at?: number) => (await forDay(day, rules, at)).approvals.stations.map((s) => s.id);

beforeEach(() => { pool = new MemoryPool(); chain = new FakeChain(); now = T0; });

describe('the signed message', () => {
  it('has fixed bytes, so the phone and the website can pin them', () => {
    const message = buildStationArchiveConsentMessage({
      ...CHAIN, stationId: WEBSITE, ownerAddress: ALICE.address, answer: 'yes', noticeKind: 'website', noticeVersion: '2',
      noticeSha256: 'ab'.repeat(32), counter: 1, expiresAt: 1_800_000_000,
    });
    const lv = (s: string) => Buffer.concat([Buffer.from([s.length, 0, 0, 0]), Buffer.from(s)]);
    expect(message.toString('hex')).toBe(Buffer.concat([
      Buffer.from('wrfcoin_station_archive_consent_v1'), lv('4242'), lv('fixture'), lv(WEBSITE), lv(ALICE.address), lv('yes'),
      lv('website'), lv('2'), lv('ab'.repeat(32)), Buffer.from('0100000000000000', 'hex'), Buffer.from('00d2496b00000000', 'hex'),
    ]).toString('hex'));
  });

  it('is accepted and starts with the next full UTC day', async () => {
    expect(await submit(PHONE, answer(ALICE, PHONE))).toMatchObject({ answer: 'yes', counter: 1, receivedAt: T0 });
    expect(await approved('2026-12-20')).toEqual([]);
    expect(await approved(DAY)).toEqual([PHONE]);
    expect(firstArchivedDay(Date.UTC(2026, 11, 21) / 1000)).toBe('2026-12-22'); // midnight: that day has begun
  });
});

describe('what is refused', () => {
  it('an old yes sent again after a stop', async () => {
    const yes = answer(ALICE, PHONE);
    await submit(PHONE, yes);
    expect(await submit(PHONE, answer(ALICE, PHONE, { answer: 'no', counter: 2 }))).toMatchObject({ answer: 'no' });
    expect(await submit(PHONE, yes)).toMatchObject({ code: 'ANSWER_OUT_OF_DATE' });
    expect(await approved()).toEqual([]);
  });

  it('a counter that skips ahead, which could use up the numbers', async () => {
    expect(await submit(PHONE, answer(ALICE, PHONE, { counter: Number.MAX_SAFE_INTEGER }))).toMatchObject({ code: 'ANSWER_OUT_OF_DATE' });
    expect(pool.rows).toEqual([]);
  });

  it.each([
    ['another station', { stationId: PHONE }],
    ['another chain', { chainId: '4243' }],
    ['another network', { networkId: 'other' }],
    ['another owner', { ownerAddress: BOB.address }],
  ])('a message signed for %s', async (_name, change) => {
    expect(await submit(WEBSITE, answer(ALICE, WEBSITE, change))).toMatchObject({ code: 'SIGNATURE_INVALID' });
    expect(pool.rows).toEqual([]);
  });

  it.each([['answer', 'no'], ['counter', 2], ['expiresAt', T0 + 301], ['signature', '00'.repeat(64)]])(
    'an answer whose %s was changed after signing', async (key, value) => {
      if (key === 'counter') await submit(PHONE, answer(ALICE, PHONE));
      const body = answer(ALICE, PHONE, {}, { [key]: value });
      expect(await submit(PHONE, body)).toMatchObject({ code: 'SIGNATURE_INVALID' });
    });

  it('an old notice, another text under the current version, or the text for the other kind of station', async () => {
    const other = { noticeKind: 'website' as const, noticeSha256: noticeSha256(RULES.notices['2'].website) };
    for (const change of [{ noticeVersion: '1' }, { noticeVersion: '3' }, { noticeVersion: 'toString' }, { noticeSha256: 'ab'.repeat(32) }, other,
      { noticeKind: 'website' as const }]) {
      expect(await submit(PHONE, answer(ALICE, PHONE, change))).toMatchObject({ code: 'NOTICE_CHANGED' });
    }
  });

  it('someone who is not the owner, an unregistered station and a station that is not active', async () => {
    expect(await submit(PHONE, answer(BOB, PHONE))).toMatchObject({ code: 'NOT_THE_OWNER' });
    chain.stations[PHONE].inGoodStanding = false;
    expect(await submit(PHONE, answer(ALICE, PHONE))).toMatchObject({ code: 'STATION_NOT_ACTIVE' });
    delete chain.stations[PHONE];
    expect(await submit(PHONE, answer(ALICE, PHONE))).toMatchObject({ code: 'NOT_THE_OWNER' });
    chain.down = true;
    expect(await submit(PHONE, answer(ALICE, PHONE))).toMatchObject({ code: 'CHAIN_UNAVAILABLE' });
    expect(pool.rows).toEqual([]);
  });

  it('an expired answer and one that stays valid too long', async () => {
    for (const expiresAt of [T0, T0 - 1, T0 + 601]) {
      expect(await submit(PHONE, answer(ALICE, PHONE, { expiresAt }))).toMatchObject({ code: 'ANSWER_EXPIRED' });
    }
    expect(await submit(PHONE, answer(ALICE, PHONE, { expiresAt: T0 + 600 }))).toMatchObject({ counter: 1 });
  });

  it('an older station id', async () => {
    for (const id of ['PWS-EXAMPLE-01', 'pws-example-a1b2c3', `${WEBSITE}\n`, WEBSITE.toUpperCase()]) {
      expect(noticeKindOf(id)).toBeNull();
      expect(await submit(id, answer(ALICE, id))).toMatchObject({ code: 'STATION_NEEDS_NEW_ID' });
    }
  });

  it('malformed bodies', async () => {
    const good = answer(ALICE, PHONE);
    const { counter: _counter, ...missing } = good;
    for (const body of [null, [], 'x', {}, missing, { ...good, note: 1 }, { ...good, counter: '1' }, { ...good, counter: 0 }, { ...good, counter: 1.5 },
      { ...good, answer: 'maybe' }, { ...good, ownerPubkey: 'zz' }, { ...good, signature: good.signature.toUpperCase() }]) {
      expect(await submit(PHONE, body)).toMatchObject({ status: 400 });
    }
    expect(pool.rows).toEqual([]);
  });
});

describe('a stop', () => {
  const stop = (counter = 2, change = {}) => answer(ALICE, PHONE, { answer: 'no', counter, ...change });

  it('works while the chain cannot be read, and for a station that is frozen', async () => {
    await submit(PHONE, answer(ALICE, PHONE));
    chain.stations[PHONE].inGoodStanding = false;
    chain.down = true;
    expect(await submit(PHONE, stop())).toMatchObject({ answer: 'no' });
  });

  it('works while the notice is a draft again, or not configured at all', async () => {
    await submit(PHONE, answer(ALICE, PHONE));
    await submit(OTHER, answer(BOB, OTHER));
    const broken: NoticeRules = { ...RULES, current: 'missing' };
    expect(await submit(PHONE, stop(), DRAFT)).toMatchObject({ answer: 'no' });
    expect(await submit(OTHER, answer(BOB, OTHER, { answer: 'no', counter: 2 }), broken)).toMatchObject({ answer: 'no' });
    expect(await submit(PHONE, answer(ALICE, PHONE, { counter: 3 }), broken)).toMatchObject({ code: 'NOTICE_NOT_FINAL' });
  });

  it('works with the notice the owner first agreed to', async () => {
    const first: NoticeRules = { ...RULES, current: '1' };
    await submit(PHONE, answer(ALICE, PHONE, { noticeVersion: '1' }), first);
    expect(await submit(PHONE, stop(2, { noticeVersion: '1' }))).toMatchObject({ answer: 'no' });
  });

  it('cannot be given by a former owner once the new owner has answered', async () => {
    await submit(PHONE, answer(ALICE, PHONE));
    chain.stations[PHONE].ownerAddress = BOB.address;
    await submit(PHONE, answer(BOB, PHONE, { counter: 2 }));
    expect(await submit(PHONE, stop(3))).toMatchObject({ code: 'NOT_THE_OWNER' });
  });
});

describe('a station that changed hands', () => {
  const back = () => { chain.stations[PHONE] = { ownerAddress: ALICE.address, ownerNonce: 2, inGoodStanding: true }; };

  it('needs a new yes even after it came back, so nobody else\'s readings are published', async () => {
    await submit(PHONE, answer(ALICE, PHONE));
    expect(await approved()).toEqual([PHONE]);
    back(); // to Bob and back again: the owner is the same, the ownership counter is not
    expect((await forDay(DAY)).leftOut).toEqual({ STATION_CHANGED: 1 });
    expect(await approved()).toEqual([]);
    now += 60;
    await submit(PHONE, answer(ALICE, PHONE, { counter: 2 }));
    expect(await approved()).toEqual([PHONE]);
  });

});

describe('a day that is made up for later', () => {
  const late = Date.UTC(2026, 11, 28, 23, 59, 59) / 1000; // the last second in which 21 December can be made
  beforeEach(async () => { await submit(PHONE, answer(ALICE, PHONE)); });

  it('has a list for seven days after it ended, and not for today or a later day', async () => {
    for (const day of ['2026-12-21', '2026-12-24', '2026-12-27']) expect(await approved(day, undefined, late)).toEqual([PHONE]);
    for (const day of ['2026-12-20', '2026-12-28', '2026-12-29']) {
      await expect(approved(day, undefined, late)).rejects.toThrow('only the last 7 finished days');
    }
    await expect(approved(DAY, undefined, late + 1)).rejects.toThrow('only the last 7 finished days');
  });

  const at = Date.UTC(2026, 11, 24, 12) / 1000;
  it.each<[string, string, () => Promise<unknown>]>([
    ['said no', 'ANSWER_NO', () => submit(PHONE, answer(ALICE, PHONE, { answer: 'no', counter: 2, expiresAt: at + 300 }))],
    ['said no and yes again', 'DAY_BEFORE_YES', async () => {
      await submit(PHONE, answer(ALICE, PHONE, { answer: 'no', counter: 2, expiresAt: at + 300 }));
      await submit(PHONE, answer(ALICE, PHONE, { counter: 3, expiresAt: at + 300 }));
    }],
    ['was stopped by hand', 'STOPPED_BY_HAND', () => holdByAlias(pool, aliasOf(PHONE), at, () => {})],
    ['changed hands and came back', 'STATION_CHANGED', async () => { chain.stations[PHONE].ownerNonce += 2; }],
    ['is not active now', 'STATION_NOT_ACTIVE', async () => { chain.stations[PHONE].inGoodStanding = false; }],
  ])('leaves out a station that %s after the day', async (_name, reason, change) => {
    expect(await approved(DAY, undefined, at)).toEqual([PHONE]);
    now = at;
    await change();
    expect(await forDay(DAY, undefined, at)).toMatchObject({ approvals: { stations: [] }, leftOut: { [reason]: 1 } });
  });
});

describe('a stop placed by hand', () => {
  const said: string[] = [];
  const hold = (alias = aliasOf(PHONE), at = now) => holdByAlias(pool, alias, at, (line) => said.push(line));
  beforeEach(async () => { said.length = 0; await submit(PHONE, answer(ALICE, PHONE)); await submit(OTHER, answer(BOB, OTHER)); });

  it('takes only that station out, until its owner says yes again', async () => {
    expect(await hold()).toBe(0);
    expect((await forDay(DAY)).leftOut).toEqual({ STOPPED_BY_HAND: 1 });
    expect(await approved()).toEqual([OTHER]);
    now += 60;
    await submit(PHONE, answer(ALICE, PHONE, { counter: 2 }));
    expect((await approved()).sort()).toEqual([PHONE, OTHER].sort());
    await hold();
    expect(await approved()).toEqual([OTHER]);
  });

  it('cannot start a station', async () => {
    await submit(PHONE, answer(ALICE, PHONE, { answer: 'no', counter: 2 }));
    await hold();
    expect(await approved()).toEqual([OTHER]);
  });

  it('changes nothing for an unknown station or a broken database, and never prints an id', async () => {
    expect(await hold('st_000000000000')).toBe(1);
    expect(await hold(PHONE)).toBe(1);
    pool.down = true;
    expect(await hold()).toBe(1);
    pool.down = false;
    await hold();
    expect(pool.holds).toHaveLength(1);
    expect(said.join('\n')).not.toMatch(/mob-|pws-|0x/);
  });
});

describe('the check before each run', () => {
  const reasons = async (rules?: NoticeRules) => (await forDay(DAY, rules)).leftOut;
  beforeEach(async () => { await submit(PHONE, answer(ALICE, PHONE)); await submit(OTHER, answer(BOB, OTHER)); });

  it('gives alias and id in the form the archive job reads', async () => {
    const { approvals } = await forDay(DAY);
    expect(approvals).toEqual({
      schema: 'wrfcoin-station-day-approvals/v1',
      stations: [{ alias: aliasOf(PHONE), id: PHONE }, { alias: aliasOf(OTHER), id: OTHER }].sort((a, b) => (a.alias < b.alias ? -1 : 1)),
    });
  });

  it('drops a station with a new owner, a frozen one, and one that is no longer registered', async () => {
    chain.stations[PHONE].ownerAddress = BOB.address;
    expect([await approved(), await reasons()]).toEqual([[OTHER], { NOT_THE_OWNER: 1 }]);
    chain.stations[PHONE] = { ownerAddress: ALICE.address, ownerNonce: 0, inGoodStanding: false };
    expect([await approved(), await reasons()]).toEqual([[OTHER], { STATION_NOT_ACTIVE: 1 }]);
    delete chain.stations[PHONE];
    expect(await approved()).toEqual([OTHER]);
  });

  it('drops every yes to an earlier notice', async () => {
    const next: NoticeRules = { notices: { ...RULES.notices, '3': RULES.notices['2'] }, current: '3' };
    expect([await approved(DAY, next), await reasons(next)]).toEqual([[], { NOTICE_CHANGED: 2 }]);
  });

  it('drops a stored answer that was changed', async () => {
    await submit(PHONE, answer(ALICE, PHONE, { answer: 'no', counter: 2 }));
    pool.rows.find((r) => r.counter === 2)!.answer = 'yes';
    expect([await approved(), await reasons()]).toEqual([[OTHER], { SIGNATURE_INVALID: 1 }]);
  });

  it('drops an answer from another chain, or a receipt time moved past its expiry', async () => {
    const row = pool.rows.find((r) => r.station_id === PHONE)!;
    row.chain_id = '1';
    expect(await reasons()).toEqual({ WRONG_CHAIN: 1 });
    Object.assign(row, { chain_id: CHAIN.chainId, received_at: T0 - 86_400 });
    expect(await reasons()).toEqual({ ANSWER_EXPIRED: 1 });
  });

  it('gives no list at all when the chain or the table cannot be read, or the day is not a date', async () => {
    for (const day of ['2026-02-30', '20-12-2026', '']) await expect(approvalsForDay(deps(), day)).rejects.toThrow('bad day');
    chain.down = true;
    await expect(forDay(DAY)).rejects.toThrow();
    chain.down = false; pool.down = true;
    await expect(forDay(DAY)).rejects.toThrow();
  });

  it('is written to a private file once, or not at all', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'archive-consent-'));
    const out = join(folder, 'approved.json');
    const said: string[] = [];
    const run = () => exportApprovals({ ...deps(), now: () => T0 + 86_400 + 86_400 }, DAY, out, (line) => said.push(line));
    try {
      chain.down = true;
      expect([await run(), existsSync(out)]).toEqual([1, false]);
      chain.down = false;
      expect(await run()).toBe(0);
      expect(JSON.parse(readFileSync(out, 'utf8')).stations).toHaveLength(2);
      expect(statSync(out).mode & 0o777).toBe(0o600);
      expect(await run()).toBe(1); // never overwritten
      expect(said.join('\n')).not.toMatch(/mob-|pws-|0x|st_/);
    } finally { rmSync(folder, { recursive: true }); }
  });

  it('can go to standard output instead, and nothing goes there when it fails', async () => {
    const said: string[] = [];
    const printed: string[] = [];
    const run = () => exportApprovals({ ...deps(), now: () => T0 + 86_400 + 86_400 }, DAY, '-', (line) => said.push(line), (text) => printed.push(text));
    chain.down = true;
    expect([await run(), printed]).toEqual([1, []]);
    chain.down = false;
    expect(await run()).toBe(0);
    expect(printed).toHaveLength(1);
    expect(JSON.parse(printed[0]).stations).toHaveLength(2);
    expect(existsSync('-')).toBe(false);
    expect(said.join('\n')).not.toMatch(/mob-|pws-|0x|st_/);
  });
});

describe('a station whose position on the chain is finer than 0.1 degree', () => {
  const url = `/c/${aliasOf(PHONE)}`;
  const app = () => express().use('/c', createStationArchiveConsentRouter({
    pool, chain: () => CHAIN, readChainStation: chain.read, now: () => now, rules: RULES, walletOf: () => ALICE.address,
  }));
  beforeEach(() => { process.env.STATION_ARCHIVE_CONSENT_ENABLED = 'true'; });
  afterEach(() => { delete process.env.STATION_ARCHIVE_CONSENT_ENABLED; });

  it.each([
    ['finer', { onGrid: false, checkedAt: null }, 'POSITION_TOO_EXACT', 'more exact than 0.1 degree'],
    ['never checked', undefined, 'POSITION_NOT_CHECKED', 'have not been able to check'],
    ['checked too long ago', { onGrid: true, checkedAt: T0 - 3601 }, 'POSITION_NOT_CHECKED', 'have not been able to check'],
  ])('cannot say yes: %s', async (_name, position, code, reason) => {
    if (position) pool.positions[PHONE] = position; else delete pool.positions[PHONE];
    const page = (await request(app()).get(url)).body;
    expect(page).toMatchObject({ canSayYes: false, cannotJoinBecause: expect.stringContaining(reason) });
    expect(await submit(PHONE, answer(ALICE, PHONE))).toMatchObject({ code });
    expect(pool.rows).toEqual([]);
    expect(await submit(PHONE, answer(ALICE, PHONE, { answer: 'no' }))).toMatchObject({ answer: 'no' });
  });

  it('is left out of the archive run when that changes after the yes, and its owner can still stop', async () => {
    await submit(PHONE, answer(ALICE, PHONE));
    expect(await approved()).toEqual([PHONE]);
    pool.positions[PHONE] = { onGrid: false, checkedAt: null };
    expect(await forDay(DAY)).toMatchObject({ approvals: { stations: [] }, leftOut: { POSITION_TOO_EXACT: 1 } });
    expect((await request(app()).get(url)).body).toMatchObject({ answer: 'yes', archiving: false, canSayYes: false });
    expect(await submit(PHONE, answer(ALICE, PHONE, { answer: 'no', counter: 2 }))).toMatchObject({ answer: 'no' });
  });

  it('keeps the stop page when the checks cannot be read, and then archives nothing', async () => {
    await submit(PHONE, answer(ALICE, PHONE));
    pool.positionsDown = true;
    expect((await request(app()).get(url)).body).toMatchObject({ answer: 'yes', archiving: false, canSayYes: false, sign: { counter: 2 } });
    await expect(forDay(DAY)).rejects.toThrow();
    expect(await submit(PHONE, answer(ALICE, PHONE, { answer: 'no', counter: 2 }))).toMatchObject({ answer: 'no' });
  });

  it('can say yes again once it is on the grid, and then sees no reason', async () => {
    pool.positions[PHONE] = { onGrid: true, checkedAt: T0 - 3600 };
    expect((await request(app()).get(url)).body).toMatchObject({ canSayYes: true, cannotJoinBecause: null });
    expect(await submit(PHONE, answer(ALICE, PHONE))).toMatchObject({ answer: 'yes' });
  });

  it('knows the grid from the chain\'s own numbers', () => {
    // Made up. The chain keeps whole 1e-7 degrees.
    for (let tenths = -1800; tenths <= 1800; tenths += 1) expect(isOnPublicGrid(Math.trunc(tenths / 2) * 1e6 / 1e7, tenths * 1e6 / 1e7)).toBe(true);
    for (const [lat, lon] of [[10.1000001, 20.5], [10.1, 20.4999999], [-10.15, 20.5], [10.1, -0.05]]) expect(isOnPublicGrid(lat, lon)).toBe(false);
  });

  it('is not judged by its elevation or its counter: owner decision 2026-12-23', async () => {
    const written: any[][] = [];
    await runStationSyncOnce({
      listStations: async () => [{ station_id: WEBSITE, owner_address: ALICE.address, provenance_class: 'real', is_active: true, latitude: 10.1, longitude: 20.5, elevation_meters: 350 }] as any,
      labels: {}, positionChecks: true,
      pool: { query: async (sql: string, params: any[] = []) => { if (sql === UPSERT_POSITIONS_SQL) written.push(params); return { rows: [] }; } } as any,
    });
    expect(written).toEqual([[[WEBSITE], [true], expect.any(Number)]]);
    chain.stations[PHONE].ownerNonce = 7;
    expect(await submit(PHONE, answer(ALICE, PHONE))).toMatchObject({ answer: 'yes', ownerNonce: 7 });
    expect(await approved()).toEqual([PHONE]);
  });

  it('is recorded by the chain sync as one true or false, only when switched on, and never stops the sync', async () => {
    const entry = (station_id: string, latitude: number) => ({ station_id, owner_address: ALICE.address, provenance_class: 'real', is_active: true, latitude, longitude: 20.5 });
    const calls: { sql: string; params: any[] }[] = [];
    const run = (broken: boolean, positionChecks?: boolean) => runStationSyncOnce({
      listStations: async () => [entry(WEBSITE, 10.1), entry(OTHER, 10.1234567)], labels: {}, positionChecks,
      pool: { query: async (sql: string, params: any[] = []) => { if (broken) throw new Error('no such table'); calls.push({ sql, params }); return { rows: [] }; } } as any,
    });
    expect(await run(false)).not.toHaveProperty('positionChecksWritten');
    expect(calls).toEqual([]);
    expect(await run(false, true)).toMatchObject({ positionChecksWritten: true });
    expect(calls).toEqual([{ sql: UPSERT_POSITIONS_SQL, params: [[WEBSITE, OTHER], [true, false], expect.any(Number)] }]);
    expect(await run(true, true)).toMatchObject({ chainStations: 2, positionChecksWritten: false });
  });
});

/** New wording that nobody has approved yet. */
const DRAFT: NoticeRules = { notices: { ...RULES.notices, draft: NOTICES['1'] }, current: 'draft' };

describe('a draft notice', () => {
  it('is accepted by no answer and no run', async () => {
    const body = answer(ALICE, PHONE, { noticeVersion: 'draft', noticeSha256: noticeSha256(NOTICES['1'].phone) });
    expect(await submit(PHONE, body, DRAFT)).toMatchObject({ code: 'NOTICE_NOT_FINAL' });
    await expect(forDay(DAY, DRAFT)).rejects.toThrow('not final');
    expect(await submit(PHONE, body, { ...DRAFT, allowDraft: true })).toMatchObject({ counter: 1 });
  });

  it('cannot be used for a stop once a final notice exists', async () => {
    const body = answer(ALICE, PHONE, { answer: 'no', noticeVersion: 'draft', noticeSha256: noticeSha256(NOTICES['1'].phone) });
    expect(await submit(PHONE, body, { ...DRAFT, current: '2' })).toMatchObject({ code: 'NOTICE_CHANGED' });
  });
});

describe('the notice the code ships', () => {
  it('is the approved text, word for word; other wording needs a new version and a new approval', () => {
    expect(CURRENT_NOTICE_VERSION).toBe('1');
    expect(Object.keys(NOTICES)).toEqual(['1']);
    expect(noticeSha256(NOTICES['1'].phone)).toBe('6a315ba6aafccc2278c33faf67787e9e56c493e1723d8379ce830beeed51c98b');
    expect(noticeSha256(NOTICES['1'].website)).toBe('9a8a817a87f3fc83c76e3cdecc4622009e970c31c1cdedd1feea69d68e3f54e7');
  });

  it('is accepted for a yes and by the archive run', async () => {
    const body = answer(ALICE, PHONE, { noticeVersion: '1', noticeSha256: noticeSha256(NOTICES['1'].phone) });
    expect(await submit(PHONE, body, DEFAULT_NOTICE_RULES)).toMatchObject({ answer: 'yes', counter: 1 });
    expect(await approved(DAY, DEFAULT_NOTICE_RULES)).toEqual([PHONE]);
  });

  it('tells phone owners about the wallet address, and website owners only what is true for them', () => {
    const { phone, website } = NOTICES['1'];
    expect(phone).toHaveLength(4);
    expect(phone[1]).toBe('Each file shows a station code, not your name. People can still link that code to you. For a phone station, anyone who knows your wallet address can work out the code.');
    expect(website[1]).toBe('Each file shows a station code, not your name. People can still link that code to you.');
    expect(website.filter((_, i) => i !== 1)).toEqual(phone.filter((_, i) => i !== 1));
  });
});

describe('the chain read', () => {
  const token = process.env.WRFCOIN_READER_TOKEN;
  beforeAll(() => { process.env.WRFCOIN_READER_TOKEN = 'fixture'; });
  afterAll(() => { if (token === undefined) delete process.env.WRFCOIN_READER_TOKEN; else process.env.WRFCOIN_READER_TOKEN = token; });
  const good = { station_id: PHONE, owner_address: `wrf${ALICE.address.slice(2).toUpperCase()}`, is_active: true, owner_ledger: { owner_nonce: 3, owner_deactivated: false, frozen: null, pending_recovery: null } };
  const read = (payload: unknown, status = 200) => readChainStation(PHONE, async () => ({ ok: status < 400, status, payload }));

  it('reports the owner in one spelling and the standing', async () => {
    expect(await read(good)).toEqual({ ownerAddress: ALICE.address, ownerNonce: 3, inGoodStanding: true });
    for (const change of [{ is_active: false }, ...[{ owner_deactivated: true }, { frozen: { since_height: 1 } }, { pending_recovery: {} }].map((l) => ({ owner_ledger: { ...good.owner_ledger, ...l } }))]) {
      expect(await read({ ...good, ...change })).toMatchObject({ inGoodStanding: false });
    }
  });

  it('says "not registered" only in the node\'s own words, and otherwise throws without details', async () => {
    expect(await read({ ok: false, error: { code: 'NOT_FOUND' } }, 404)).toBeNull();
    const { frozen: _frozen, ...ledger } = good.owner_ledger;
    for (const [payload, status] of [[{}, 404], [good, 500], [{ ...good, owner_ledger: ledger }, 200], [{ ...good, owner_ledger: { ...good.owner_ledger, owner_nonce: '3' } }, 200], [{ ...good, station_id: OTHER }, 200], [{ ...good, owner_address: 'x' }, 200], [null, 200]] as const) {
      await expect(read(payload, status)).rejects.toThrow(/^the chain did not report the station owner$/);
    }
  });
});

describe('the route', () => {
  let logged: string[];
  let login: string | null;
  const spies: jest.SpyInstance[] = [];
  const app = (rules: NoticeRules = RULES, perMinute = 1000) => express().use('/c', createStationArchiveConsentRouter({
    pool, chain: () => CHAIN, readChainStation: chain.read, now: () => now, rules, perMinute, walletOf: () => login,
  }));
  beforeEach(() => {
    process.env.STATION_ARCHIVE_CONSENT_ENABLED = 'true';
    login = ALICE.address;
    logged = [];
    for (const stream of [process.stdout, process.stderr]) {
      spies.push(jest.spyOn(stream, 'write').mockImplementation(((chunk: unknown) => { logged.push(String(chunk)); return true; }) as never));
    }
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      spies.push(jest.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(String).join(' ')); }));
    }
  });
  afterEach(() => { spies.splice(0).forEach((spy) => spy.mockRestore()); delete process.env.STATION_ARCHIVE_CONSENT_ENABLED; });

  it('does not exist unless the switch is exactly "true"', async () => {
    for (const value of [undefined, 'false', '1', 'TRUE']) {
      if (value === undefined) delete process.env.STATION_ARCHIVE_CONSENT_ENABLED; else process.env.STATION_ARCHIVE_CONSENT_ENABLED = value;
      expect((await request(app()).get(`/c/${aliasOf(PHONE)}`)).status).toBe(404);
      expect((await request(app()).post(`/c/${aliasOf(PHONE)}`).send(answer(ALICE, PHONE))).status).toBe(404);
      expect((await request(app()).post(`/c/${aliasOf(PHONE)}`).type('json').send('{')).status).toBe(404);
    }
    expect([pool.rows.length, chain.reads]).toEqual([0, 0]);
  });

  it('takes the owner from the page to yes and back to no', async () => {
    const url = `/c/${aliasOf(PHONE)}`;
    const page = (await request(app()).get(url)).body;
    expect(page).toMatchObject({ answer: null, archiving: false, notice: { kind: 'phone', version: '2', paragraphs: ['phone text', 'second'] }, sign: { stationId: PHONE, counter: 1 } });
    expect(page.notice.sha256).toBe(noticeSha256(page.notice.paragraphs));
    expect((await request(app()).post(url).send(answer(ALICE, PHONE))).body).toEqual({ success: true, answer: 'yes', firstArchivedDay: DAY });
    expect((await request(app()).get(url)).body).toMatchObject({ answer: 'yes', archiving: true, firstArchivedDay: DAY, sign: { counter: 2 } });
    login = null; // a stop needs only the signature
    expect((await request(app()).post(url).send(answer(ALICE, PHONE, { answer: 'no', counter: 2 }))).status).toBe(201);
    login = ALICE.address;
    expect((await request(app()).get(url)).body).toMatchObject({ answer: 'no', archiving: false, firstArchivedDay: null });
  });

  it('shows a stop placed by hand as not archiving', async () => {
    await submit(PHONE, answer(ALICE, PHONE));
    await holdByAlias(pool, aliasOf(PHONE), now, () => {});
    expect((await request(app()).get(`/c/${aliasOf(PHONE)}`)).body).toMatchObject({ answer: 'yes', archiving: false, stoppedByHand: true, firstArchivedDay: null });
  });

  it('shows a yes to an earlier notice as not archiving', async () => {
    await submit(PHONE, answer(ALICE, PHONE, { noticeVersion: '1' }), { ...RULES, current: '1' });
    expect((await request(app()).get(`/c/${aliasOf(PHONE)}`)).body).toMatchObject({ answer: 'yes', archiving: false, firstArchivedDay: null });
  });

  it('shows nothing to anyone else, and a new owner starts without an answer', async () => {
    const url = `/c/${aliasOf(PHONE)}`;
    await submit(PHONE, answer(ALICE, PHONE));
    login = null;
    expect((await request(app()).get(url)).status).toBe(401);
    login = BOB.address;
    const stranger = await request(app()).get(url);
    expect([stranger.status, stranger.body]).toEqual([404, (await request(app()).get('/c/st_000000000000')).body]);
    chain.stations[PHONE].ownerAddress = BOB.address;
    expect((await request(app()).get(url)).body).toMatchObject({ answer: null, archiving: false, sign: { counter: 2 } });
  });

  it('tells an older station it needs a new id, and refuses raw ids in the address', async () => {
    pool.stations.push('PWS-EXAMPLE-01');
    chain.stations['PWS-EXAMPLE-01'] = { ownerAddress: ALICE.address, ownerNonce: 0, inGoodStanding: true };
    expect((await request(app()).get(`/c/${aliasOf('PWS-EXAMPLE-01')}`)).body)
      .toEqual({ success: true, needsNewId: true, message: 'This station needs a new ID before it can join the archive.' });
    expect((await request(app()).get(`/c/${PHONE}`)).status).toBe(404);
  });

  it('still offers a stop, and only a stop, when no notice is final', async () => {
    await submit(PHONE, answer(ALICE, PHONE));
    const url = `/c/${aliasOf(PHONE)}`;
    const broken: NoticeRules = { ...RULES, current: 'missing' };
    const page = await request(app(broken)).get(url);
    expect([page.status, page.body]).toMatchObject([200, { answer: 'yes', archiving: false, canSayYes: false, notice: { version: '2' }, sign: { stationId: PHONE, counter: 2 } }]);
    const { version, kind, sha256 } = page.body.notice;
    const stop = answer(ALICE, PHONE, { answer: 'no', counter: 2, noticeVersion: version, noticeKind: kind, noticeSha256: sha256 });
    expect((await request(app(broken)).post(url).send(stop)).status).toBe(201);
    expect((await request(app(broken)).get(url)).status).toBe(503); // nothing left to stop
  });

  it('offers the stop even while the chain cannot be read, but only to whoever said yes', async () => {
    const url = `/c/${aliasOf(PHONE)}`;
    await submit(PHONE, answer(ALICE, PHONE));
    chain.down = true;
    expect((await request(app()).get(url)).body).toMatchObject({ answer: 'yes', archiving: false, canSayYes: false, sign: { counter: 2 } });
    login = BOB.address;
    expect((await request(app()).get(url)).status).toBe(503);
  });

  it('shows a yes from before the station changed hands as not archiving', async () => {
    await submit(PHONE, answer(ALICE, PHONE));
    chain.stations[PHONE].ownerNonce += 1;
    expect((await request(app()).get(`/c/${aliasOf(PHONE)}`)).body).toMatchObject({ answer: 'yes', archiving: false, canSayYes: true, stationChanged: true, firstArchivedDay: null });
  });

  it('offers nothing to sign while the notice is a draft', async () => {
    const draft = app(DRAFT);
    expect((await request(draft).get(`/c/${aliasOf(PHONE)}`)).body.error.code).toBe('NOTICE_NOT_FINAL');
    expect((await request(draft).post(`/c/${aliasOf(PHONE)}`).send(answer(ALICE, PHONE))).body.error.code).toBe('NOTICE_NOT_FINAL');
  });

  it('limits requests', async () => {
    const limited = app(RULES, 2);
    const codes = [];
    for (let i = 0; i < 3; i += 1) codes.push((await request(limited).get(`/c/${aliasOf(PHONE)}`)).status);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('never puts a raw id or an address in a log line or an error', async () => {
    const url = `/c/${aliasOf(PHONE)}`;
    const answers: string[] = [];
    const post = async (body: unknown) => {
      const res = await request(app()).post(url).type('json').send(typeof body === 'string' ? body : JSON.stringify(body));
      expect(res.status).toBeGreaterThanOrEqual(400);
      answers.push(res.text);
    };
    await post(answer(BOB, PHONE));
    await post(answer(ALICE, PHONE, { chainId: '1' }));
    await post(answer(ALICE, PHONE, { counter: 5 }));
    await post({ ...answer(ALICE, PHONE), signature: PHONE });
    await post(`{"${PHONE}":${ALICE.address}`);
    chain.down = true;
    await post(answer(ALICE, PHONE));
    answers.push((await request(app()).get(url)).text);
    pool.down = true;
    await post(answer(ALICE, PHONE));
    answers.push((await request(app()).get(url)).text);
    for (const text of [...answers, ...logged]) {
      for (const secret of [PHONE, ALICE.address, BOB.address, ALICE.address.slice(2)]) expect(text).not.toContain(secret);
    }
  });
});
