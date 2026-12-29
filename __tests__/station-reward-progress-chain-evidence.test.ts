/**
 * backend S10 / #1232: with no station_reward_cycles row (nothing writes that table),
 * reward-progress answers from the chain: the station's newest commits joined to core4's
 * per-commit reward evidence, so a paid station is REWARDED and an unreadable chain is
 * UNKNOWN, never AWAITING_OBSERVATION. Evidence bodies follow core4 RewardEvidenceResponse.
 */
jest.mock('../database/index.js', () => ({ executeQuery: jest.fn() }), { virtual: true });
import { expectedIdentity } from '../server/services/chain-identity.js';
import { getStationRewardProgress } from '../server/services/station-reward-progress.js';
import { createStationChainEvidenceReader } from '../server/services/station-chain-reward-evidence.js';
import { createChainTailReader } from '../server/services/chain-station-tail.js';
import { fakeCore4Chain } from './fixtures/fake-core4-chain.js';

const NOW = new Date('2026-09-30T12:00:00.000Z');
const OWNER = '0x' + '11'.repeat(20);
const chain = { chain_id: '111', network_id: 'mainnet', genesis_hash: '0x' + 'cd'.repeat(32), height: 1050, finalized_height: 1030 };
const pins = ['WRFCOIN_CHAIN_ID','WRFCOIN_NETWORK_ID','WRFCOIN_GENESIS_HASH'];
const saved = pins.map(k => process.env[k]);
beforeEach(() => {
  Object.assign(process.env,{ WRFCOIN_CHAIN_ID:'111', WRFCOIN_NETWORK_ID:'mainnet',
    WRFCOIN_GENESIS_HASH: chain.genesis_hash });
});
afterEach(() => pins.forEach((key,i) => {
  if (saved[i] === undefined) delete process.env[key];
  else process.env[key] = saved[i];
}));
const STATION = { station_id: 'mob-abc', owner_address: OWNER, created_at: '2026-09-30T10:00:00.000Z' };
const H = (n: number) => n.toString(16).padStart(64, '0');

function pool(cycle: Record<string, unknown> | null) {
  return { query: jest.fn(async (sql: string) => ({ rows: /station_reward_cycles/.test(sql) ? (cycle ? [cycle] : []) : [STATION] })) };
}
const rewardedBody = (n: number, amount = '150000000') => ({
  commit_id: H(n), chain,
  contribution: {commit_id:H(n),station_id:STATION.station_id,contribution_type:'contribution',
    reward_status:'paid',reward_finalized:true,reward_amount:amount,provenance_class:'real'},
  account:{address:OWNER,earned_balance_total:amount,credit_covers_reward:true},
  reward: { address: OWNER, amount, reason: 'contribution:'+H(n), station_id: 'mob-abc',
    provenance_class:'real', reward_eligible: true, finalized: true },
  block: { height: 900 + n, hash: 'cd'.repeat(32), timestamp: 1_790_000_000, finalized: true },
  rewarded: true, rewarded_blocker: null,
});
const pendingBody = (n: number, blocker = 'no_reward_record') => ({ chain, commit_id: H(n), contribution:{commit_id:H(n),station_id:STATION.station_id,contribution_type:'contribution'}, reward: null, block: null, account: null, rewarded: false, rewarded_blocker: blocker });

function reader(opts: { commits: number[]; evidence: Record<string, any>; token?: string | null; tail?: 'ok' | 'unavailable'; window?: { complete: boolean; fromHeight: number | null } }) {
  const fetchCore4Json = jest.fn(async (path: string) => {
    const m = /\/contributions\/([0-9a-f]{64})\/reward-evidence$/.exec(path);
    const e = m ? opts.evidence[m[1]] : undefined;
    if (e === 'down' || e === undefined) return { ok: false, status: 503, payload: null };
    return { ok: true, status: 200, payload: { ok: true, data: e } };
  });
  const chainTail = {
    latest: jest.fn(async () => opts.tail === 'unavailable'
      ? ({ kind: 'unavailable', reason: 'X' } as any)
      : ({ kind: 'ok', items: opts.commits.map((n) => ({ commit_id: H(n), height: 100 + n, observed_at: 1_790_000_000 + n })), chainHeight: 200, fromHeight: opts.window ? opts.window.fromHeight : 1, toHeight: 200, complete: opts.window ? opts.window.complete : true } as any)),
    lastSeenMs: jest.fn(async () => null),
  };
  const read = createStationChainEvidenceReader({
    fetchCore4Json: fetchCore4Json as any,
    readerToken: () => (opts.token === undefined ? 'reader' : opts.token ?? undefined),
    chainTail: chainTail as any,
  });
  return { read, fetchCore4Json, chainTail };
}
const progress = (r: ReturnType<typeof reader>, cycle: Record<string, unknown> | null = null) =>
  getStationRewardProgress(pool(cycle) as any, STATION.station_id, OWNER, NOW, { chainEvidence: r.read });

describe('reward-progress from chain evidence when no cycle row exists', () => {
  it('no commits on chain -> AWAITING_OBSERVATION (unchanged)', async () => {
    const p = await progress(reader({ commits: [], evidence: {} }));
    expect(p.state).toBe('AWAITING_OBSERVATION');
    expect((p as any).source).toBeUndefined();
  });

  it.each([
    ['an incomplete scan (budget/cursor) is transient trouble', { complete: false, fromHeight: 1 }, 'CORE_UNAVAILABLE', true],
    ['an incomplete scan with no lower bound', { complete: false, fromHeight: null }, 'CORE_UNAVAILABLE', true],
    ['a complete window that does not reach the chain start cannot prove absence', { complete: true, fromHeight: 745 }, 'HISTORY_WINDOW_LIMIT', false],
    ['a complete scan with no known lower bound cannot prove absence', { complete: true, fromHeight: null }, 'HISTORY_WINDOW_LIMIT', false],
  ])('empty tail: %s -> UNKNOWN, never AWAITING_OBSERVATION', async (_l, window, code, retrySafe) => {
    const p: any = await progress(reader({ commits: [], evidence: {}, window }));
    expect(p.state).toBe('UNKNOWN');
    expect(p.diagnostic).toMatchObject({ code, retrySafe });
  });

  it('empty tail is AWAITING_OBSERVATION only when a complete scan reached the chain start', async () => {
    expect((await progress(reader({ commits: [], evidence: {}, window: { complete: true, fromHeight: 1 } }))).state).toBe('AWAITING_OBSERVATION');
    expect((await progress(reader({ commits: [], evidence: {}, window: { complete: true, fromHeight: 0 } }))).state).toBe('AWAITING_OBSERVATION');
  });

  describe('with the REAL chain-tail reader over core4-shaped windows', () => {
    const NOW_S = 1_790_000_000;
    function real(chainHeight: number, reveals: Array<{ station: string; height: number }>) {
      const base = fakeCore4Chain(chainHeight, reveals.map((r) => ({ ...r, observedAt: NOW_S })));
      // The fixture's commit ids are short; give them 64-hex ids and answer reward evidence.
      const core4 = jest.fn(async (path: string, options?: any) => {
        const ev = /\/contributions\/([0-9a-f]{64})\/reward-evidence$/.exec(path);
        if (ev) return { ok: true, status: 200, payload: { ok: true, data: pendingBody(parseInt(ev[1],16), 'no_reward_record') } };
        const r: any = await (base as any)(path, options);
        for (const it of r.payload?.data?.items ?? []) it.commit_id = H(it.height);
        return r;
      });
      const tail = createChainTailReader({ fetchCore4Json: core4 as any, readerToken: () => 'reader', now: () => NOW_S * 1000 } as any);
      const evidence = createStationChainEvidenceReader({ fetchCore4Json: core4 as any, readerToken: () => 'reader', chainTail: tail });
      return (station: string) => evidence(station);
    }
    it('a small chain with no reveal for the station: absence IS established -> none', async () => {
      expect(await real(100, [{ station: 'other', height: 50 }])('mob-abc')).toEqual({ kind: 'none' });
    });
    it('a long chain whose only station commit is older than the window -> history_limited, not none', async () => {
      expect(await real(1000, [{ station: 'mob-abc', height: 10 }])('mob-abc')).toEqual({ kind: 'history_limited' });
    });
    it('a long chain with no commit anywhere in the window -> history_limited', async () => {
      expect(await real(1000, [{ station: 'other', height: 990 }])('mob-abc')).toEqual({ kind: 'history_limited' });
    });
    it('a commit inside the window is still found (positive control)', async () => {
      const r: any = await real(1000, [{ station: 'mob-abc', height: 990 }])('mob-abc');
      expect(r.kind).toBe('observed');
      expect(r.commitId).toBe(H(990));
    });
  });

  it('a proven reward -> REWARDED with core4\'s amount and block, marked chain-derived', async () => {
    const p: any = await progress(reader({ commits: [3], evidence: { [H(3)]: rewardedBody(3) } }));
    expect(p.state).toBe('REWARDED');
    expect(p.source).toBe('chain-evidence');
    expect(p.reward).toMatchObject({ amountBaseUnits: '150000000', reason: 'contribution:'+H(3), blockHeight: 903, blockHash: 'cd'.repeat(32) });
    expect(p.contribution.commitId).toBe(H(3));
    expect(p.chain).toMatchObject({chainId:'111',networkId:'mainnet',genesisHash:chain.genesis_hash});
    expect(p.reward).toMatchObject({finalityPolicy:'BFT',authoritativeFinalizedHeight:1030});
  });

  it('the newest commit unpaid but an older one paid -> REWARDED (rewards lag), using the paid commit', async () => {
    const p: any = await progress(reader({ commits: [5, 4, 3], evidence: { [H(5)]: pendingBody(5), [H(4)]: rewardedBody(4, '7'), [H(3)]: rewardedBody(3) } }));
    expect(p.state).toBe('REWARDED');
    expect(p.contribution.commitId).toBe(H(4));
    expect(p.reward.amountBaseUnits).toBe('7');
  });

  it('observed but nothing proven paid -> OBSERVATION_RECEIVED with the blocker, never REWARDED', async () => {
    const p: any = await progress(reader({ commits: [2], evidence: { [H(2)]: pendingBody(2, 'reward_not_finalized') } }));
    expect(p.state).toBe('OBSERVATION_RECEIVED');
    expect(p.reward).toBeNull();
    expect(p.diagnostic).toMatchObject({ code: 'REWARD_NOT_FINALIZED', retrySafe: true });
  });

  it('rewarded:true with a zero or malformed amount is not REWARDED', async () => {
    for (const amount of ['0', '-1', '1.5', 'x']) {
      const p: any = await progress(reader({ commits: [2], evidence: { [H(2)]: rewardedBody(2, amount) } }));
      expect(p.state).toBe('OBSERVATION_RECEIVED');
    }
  });

  it('rewarded:false is never REWARDED even with a reward amount present', async () => {
    const body: any = rewardedBody(2); body.rewarded = false; body.rewarded_blocker = 'reward_not_finalized';
    expect((await progress(reader({ commits: [2], evidence: { [H(2)]: body } })) as any).state).toBe('OBSERVATION_RECEIVED');
  });

  it.each([
    ['every evidence read fails', { commits: [2, 1], evidence: { [H(2)]: 'down', [H(1)]: 'down' } }],
    ['the tail is unavailable', { commits: [2], evidence: {}, tail: 'unavailable' as const }],
    ['no reader credential', { commits: [2], evidence: { [H(2)]: pendingBody(2) }, token: null }],
  ])('%s -> UNKNOWN CORE_UNAVAILABLE, not AWAITING_OBSERVATION', async (_l, opts) => {
    const p: any = await progress(reader(opts as any));
    expect(p.state).toBe('UNKNOWN');
    expect(p.evidenceFresh).toBe(false);
    expect(p.diagnostic).toMatchObject({ code: 'CORE_UNAVAILABLE', retrySafe: true });
  });

  it('a cycle row wins: the chain is not consulted', async () => {
    const r = reader({ commits: [2], evidence: { [H(2)]: rewardedBody(2) } });
    const cycle = {
      cycle_id: 'c1', station_id: STATION.station_id, owner_address: OWNER, observation_id: '1', observation_digest: 'a'.repeat(64),
      observation_observed_at: '2026-09-30T11:55:00.000Z', observation_accepted_at: '2026-09-30T11:55:01.000Z',
      lifecycle_state: 'OBSERVATION_RECEIVED', failure_code: null, stalled_since: null, evidence_refreshed_at: '2026-09-30T11:59:00.000Z',
    };
    const p: any = await progress(r, cycle);
    expect(p.state).toBe('OBSERVATION_RECEIVED');
    expect(r.chainTail.latest).not.toHaveBeenCalled();
    expect(r.fetchCore4Json).not.toHaveBeenCalled();
  });

  it('costs at most 5 evidence reads per request and caches on repeat', async () => {
    const commits = [1, 2, 3, 4, 5, 6, 7, 8];
    const ev = Object.fromEntries(commits.map((n) => [H(n), pendingBody(n)]));
    const r = reader({ commits, evidence: ev });
    await progress(r); await progress(r);
    expect(r.fetchCore4Json).toHaveBeenCalledTimes(5);
  });

  it('the reader never throws', async () => {
    const read = createStationChainEvidenceReader({
      fetchCore4Json: (async () => { throw new Error('boom'); }) as any,
      readerToken: () => 'r',
      chainTail: { latest: async () => { throw new Error('boom'); }, lastSeenMs: async () => null } as any,
    });
    await expect(read('s')).resolves.toEqual({ kind: 'unavailable' });
  });
});


describe('wallet and network binding of an earned observation', () => {
  const paid=rewardedBody(3);
  it.each([
    {chain: {...chain, chain_id:'888',network_id:'testnet'}},
    {chain: {...chain, chain_id:111}},
    {chain: {...chain, genesis_hash:'aa'.repeat(32)}},
    {chain: {...chain, finalized_height:902}},
    {chain: {...chain, height:1029}},
    {commit_id: H(5)},
    {reward: {...paid.reward, reason:'forecast:'+H(3)}},
    {reward: {...paid.reward, reason:'contribution:'+H(4)}},
    {reward: {...paid.reward, station_id:'other'}},
    {reward: {...paid.reward, provenance_class:'synthetic'}},
    {reward: {...paid.reward, finalized:false}},
    {reward: {...paid.reward, address:'0x'+'22'.repeat(20)}, account: {...paid.account,address:'0x'+'22'.repeat(20)}},
    {block: {...paid.block, hash:'0'.repeat(64)}},
    {block: {...paid.block, finalized:false}},
    {account: {...paid.account, earned_balance_total:'0'}},
    {account: {...paid.account, address:'0x'+'22'.repeat(20)}},
    {contribution: {...paid.contribution, reward_amount:'1'}},
    {contribution: {...paid.contribution, commit_id:H(5)}},
    {rewarded_blocker:'block_not_finalized'},
  ])('never attributes conflicting chain evidence to the owner', async change => {
    const r=reader({commits:[3],evidence:{[H(3)]:{...paid,...change}}});
    const result=await progress(r);
    expect(result.state).not.toBe('REWARDED');
    expect(result.reward).toBeNull();
  });
  it('reports only the observed commitment actually verified, even when the newest read fails', async () => {
    const r=reader({commits:[3,2],evidence:{[H(3)]:'down',[H(2)]:pendingBody(2)}});
    const result=await progress(r);
    expect(result.state).toBe('OBSERVATION_RECEIVED');
    expect(result.observation?.id).toBe(H(2));
    expect(result).toMatchObject({nodeEvidenceVersion:1,chain:{chainId:'111'}});
  });
  it('keeps reward evidence scoped to the recorded block-one hash on a database cycle', async () => {
    const r=reader({commits:[3],evidence:{[H(3)]:paid}});
    const result=await progress(r,{station_id:STATION.station_id, owner_address:OWNER,
      lifecycle_state:'REWARDED', network_id:'testnet', chain_id:'888', genesis_hash:chain.genesis_hash});
    expect(result.state).toBe('UNKNOWN');
    expect(result.reward).toBeNull();
  });
  it('never reuses paid evidence across network changes or a missing pin', async () => {
    const r=reader({commits:[3],evidence:{[H(3)]:paid}});
    expect((await progress(r)).state).toBe('REWARDED');
    process.env.WRFCOIN_GENESIS_HASH='ab'.repeat(32);
    expect((await progress(r)).state).toBe('UNKNOWN');
    delete process.env.WRFCOIN_GENESIS_HASH;
    expect((await progress(r)).state).toBe('UNKNOWN');
  });
});

describe('unpinned station reads', () => {
  const testnet = { ...chain, chain_id: '888', network_id: 'testnet' };
  beforeEach(() => {
    process.env.WRFCOIN_CHAIN_ID = '888';
    process.env.WRFCOIN_NETWORK_ID = 'testnet';
    delete process.env.WRFCOIN_GENESIS_HASH;
  });

  it('returns observed and earned progress without asserting a genesis or changing strict identity', async () => {
    expect(expectedIdentity()).toBeNull();
    const identity = { chainId: '888', networkId: 'testnet', genesisHash: null };
    const r = reader({ commits: [3], evidence: { [H(3)]: { ...rewardedBody(3), chain: testnet } } });
    expect(await progress(r)).toMatchObject({
      state: 'REWARDED', chain: identity, reward: { amountBaseUnits: '150000000', address: OWNER },
    });
    const pending = reader({ commits: [3], evidence: {
      [H(3)]: { ...pendingBody(3), chain: { ...testnet, genesis_hash: undefined } },
    } });
    expect(await progress(pending)).toMatchObject({ state: 'OBSERVATION_RECEIVED', chain: identity });
    process.env.WRFCOIN_GENESIS_HASH = 'ab'.repeat(32);
    expect((await progress(r)).state).toBe('UNKNOWN');
    expect(r.fetchCore4Json).toHaveBeenCalledTimes(2);
  });

  it('still requires the current owner and finalized credit on unpinned testnet', async () => {
    const paid = rewardedBody(3);
    const other = '0x' + '22'.repeat(20);
    for (const change of [
      { reward: { ...paid.reward, address: other }, account: { ...paid.account, address: other } },
      { block: { ...paid.block, finalized: false } },
    ]) {
      const r = reader({ commits: [3], evidence: { [H(3)]: { ...paid, chain: testnet, ...change } } });
      expect((await progress(r)).reward).toBeNull();
    }
  });

  it('refuses unpinned mainnet before reading the tail', async () => {
    process.env.WRFCOIN_CHAIN_ID = '111';
    process.env.WRFCOIN_NETWORK_ID = 'mainnet';
    const r = reader({ commits: [3], evidence: { [H(3)]: rewardedBody(3) } });
    expect((await progress(r)).state).toBe('UNKNOWN');
    expect(r.chainTail.latest).not.toHaveBeenCalled();
  });

  it.each([{ chain_id: '111' }, { network_id: 'mainnet' }, { chain_id: 888 }, { network_id: undefined }])(
    'rejects mismatched unpinned evidence %j', async change => {
      const r = reader({ commits: [3], evidence: {
        [H(3)]: { ...rewardedBody(3), chain: { ...testnet, ...change } },
      } });
      expect(await progress(r)).toMatchObject({ state: 'UNKNOWN', reward: null });
      expect(r.fetchCore4Json).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['', 'bad', '0'.repeat(64), ' '])('refuses a configured invalid pin %j', async hash => {
    process.env.WRFCOIN_GENESIS_HASH = hash;
    const r = reader({ commits: [3], evidence: { [H(3)]: { ...rewardedBody(3), chain: testnet } } });
    expect((await progress(r)).state).toBe('UNKNOWN');
    expect(r.chainTail.latest).not.toHaveBeenCalled();
  });

  it('requires both explicit testnet settings', async () => {
    const r = reader({ commits: [], evidence: {} });
    delete process.env.WRFCOIN_CHAIN_ID;
    expect((await progress(r)).state).toBe('UNKNOWN');
    process.env.WRFCOIN_CHAIN_ID = '888';
    delete process.env.WRFCOIN_NETWORK_ID;
    expect((await progress(r)).state).toBe('UNKNOWN');
    expect(r.chainTail.latest).not.toHaveBeenCalled();
  });
});
