import { describe, it, expect } from '@jest/globals';
import { canonicalMac, canonicalMacText, macHex, macHexSql, sameMac } from '../server/utils/device-mac.js';
import { hasProviderCredentials, type WebsiteExportRow } from '../server/services/website-station-export.js';
import {
  CLAIM_TABLES_EXIST_SQL, REWRITE_STORED_MAC_SQL, SELECT_CLAIMED_STATIONS_SQL, SELECT_ON_CHAIN_STATIONS_SQL, SELECT_STORED_MACS_SQL,
  SET_ASIDE_STORED_MAC_SQL,
  legacyCanonicalMac, planStationMacNormalization, runStationMacNormalization,
} from '../server/services/station-mac-normalization.js';

// Synthetic MACs and station ids only.
describe('the one MAC canonicalizer', () => {
  it('takes exactly 12 hex digits once : and - are removed', () => {
    for (const ok of ['aa:bb:cc:dd:ee:ff', 'AA-BB-CC-DD-EE-FF', 'aabbccddeeff', ' Aa:bB-cc:dd-ee:ff ', 'aabb:ccdd-eeff']) {
      expect(macHex(ok)).toBe('aabbccddeeff');
      expect(canonicalMacText(ok)).toBe('aa:bb:cc:dd:ee:ff');
    }
    for (const bad of ['aa:bb:cc:dd:ee:ffg', 'aa:bb:cc:dd:ee:fg', 'aa:bb:cc:dd:ee', 'aabbccddeeff00', 'aa.bb.cc.dd.ee.ff',
      'aa bb cc dd ee ff', 'gg:bb:cc:dd:ee:ff', '', 12, null, undefined]) {
      expect(macHex(bad)).toBeNull();
      expect(canonicalMacText(bad)).toBeNull();
    }
  });

  it('the website export reads a device only for a stored value that is a MAC', () => {
    const credentials = { encryptedApiKey: 'k', keyIv: 'i', keyTag: 't', encryptedAppKey: 'a', appIv: 'i', appTag: 't' };
    const row = (mac: string | null) => ({ mac, credentials } as unknown as WebsiteExportRow);
    expect(hasProviderCredentials(row('aa:bb:cc:dd:ee:ff'))).toBe(true);
    expect(hasProviderCredentials(row('AA-BB-CC-DD-EE-FF'))).toBe(true);
    // A legacy stored spelling still reads; something that is not a MAC never does.
    expect(hasProviderCredentials(row('aa.bb.cc.dd.ee.ff'))).toBe(true);
    for (const notMac of ['aa:bb:cc:dd:ee:ffg', 'aa:bb:cc:dd:ee:fg', 'aa:bb:cc:dd:ee', null]) {
      expect(hasProviderCredentials(row(notMac))).toBe(false);
    }
  });

  it('compares validated keys only, in JS and in SQL: a malformed value matches nothing', () => {
    expect(canonicalMac('AA:BB:CC:DD:EE:FF')).toBe('aabbccddeeff');
    expect(canonicalMac(undefined)).toBeNull();
    for (const bad of ['aa:bb:cc:dd:ee:ffg', 'xaa:bb:cc:dd:ee:ff', 'aa:bb:cc:dd:ee:ff:0', '', undefined, 12]) {
      expect(canonicalMac(bad)).toBeNull();
      expect(sameMac(bad, 'aa:bb:cc:dd:ee:ff')).toBe(false);
      expect(sameMac('aa:bb:cc:dd:ee:ff', bad)).toBe(false);
    }
    expect(sameMac(undefined, undefined)).toBe(false);
    expect(sameMac('AA-BB-CC-DD-EE-FF', 'aabbccddeeff')).toBe(true);
    expect(macHexSql("metadata->>'mac'")).toBe(
      "(CASE WHEN regexp_replace(lower(COALESCE(metadata->>'mac', '')), '[[:space:].:-]', '', 'g') ~ '^[0-9a-f]{12}$' "
      + "THEN regexp_replace(lower(COALESCE(metadata->>'mac', '')), '[[:space:].:-]', '', 'g') END)");
  });
});

describe('stored MAC normalization (one-off)', () => {
  const rows = [
    { stationId: 'pws-0000000000000001', mac: 'aa:bb:cc:dd:ee:01' }, // already canonical
    { stationId: 'pws-0000000000000002', mac: 'AA-BB-CC-DD-EE-02' }, // other spelling
    { stationId: 'pws-0000000000000003', mac: 'aa bb cc dd ee 03' }, // legacy roster separators
    { stationId: 'pws-0000000000000004', mac: 'aa:bb:cc:dd:ee:01g' }, // not a MAC
    { stationId: 'pws-0000000000000005', mac: '   ' },
    { stationId: 'pws-0000000000000006', mac: null },
    { stationId: 'pws-0000000000000007', mac: 'AABBCCDDEE01' }, // same device as 1
  ];

  it('rewrites spellings, sets aside what is not a MAC, leaves blanks, and names shared devices', () => {
    expect(legacyCanonicalMac('aa.bb.cc.dd.ee.03')).toBe('aa:bb:cc:dd:ee:03');
    const plan = planStationMacNormalization(rows);
    expect(plan.rewrite).toEqual([
      { stationId: 'pws-0000000000000002', from: 'AA-BB-CC-DD-EE-02', to: 'aa:bb:cc:dd:ee:02' },
      { stationId: 'pws-0000000000000003', from: 'aa bb cc dd ee 03', to: 'aa:bb:cc:dd:ee:03' },
      { stationId: 'pws-0000000000000007', from: 'AABBCCDDEE01', to: 'aa:bb:cc:dd:ee:01' },
    ]);
    expect(plan.setAside).toEqual([{ stationId: 'pws-0000000000000004', from: 'aa:bb:cc:dd:ee:01g' }]);
    expect(plan.unchanged).toBe(3);
    expect(plan.sharedDevices).toEqual([['pws-0000000000000001', 'pws-0000000000000007']]);
    // Running it again on its own output changes nothing.
    const after = rows.map((r) => {
      const w = plan.rewrite.find((x) => x.stationId === r.stationId);
      return plan.setAside.some((x) => x.stationId === r.stationId) ? { ...r, mac: undefined } : w ? { ...r, mac: w.to } : r;
    });
    const again = planStationMacNormalization(after);
    expect(again.rewrite).toEqual([]);
    expect(again.setAside).toEqual([]);
  });

  function client(read: Array<Record<string, unknown>>) {
    const calls: Array<[string, unknown[] | undefined]> = [];
    return {
      calls,
      async query(sql: string, params?: unknown[]) {
        calls.push([sql, params]);
        if (sql === SELECT_STORED_MACS_SQL) return { rows: read };
        return { rows: [], rowCount: 1 };
      },
    };
  }
  const read = rows.map((r) => ({ station_id: r.stationId, mac: r.mac }));

  it('a dry run reads under lock, writes nothing and rolls back', async () => {
    const c = client(read);
    const out = await runStationMacNormalization(c, { apply: false });
    expect(out.plan.rewrite).toHaveLength(3);
    expect(c.calls.map(([sql]) => sql)).toEqual(['BEGIN', SELECT_STORED_MACS_SQL, CLAIM_TABLES_EXIST_SQL, 'ROLLBACK']);
    expect(SELECT_STORED_MACS_SQL).toContain('FOR UPDATE');
  });

  it('apply writes each row fenced on the value it read, then commits', async () => {
    const c = client(read);
    const out = await runStationMacNormalization(c, { apply: true });
    expect(out).toMatchObject({ rewritten: 3, setAside: 1 });
    const writes = c.calls.filter(([sql]) => sql === REWRITE_STORED_MAC_SQL || sql === SET_ASIDE_STORED_MAC_SQL);
    expect(writes).toContainEqual([REWRITE_STORED_MAC_SQL, ['pws-0000000000000002', 'aa:bb:cc:dd:ee:02', '"AA-BB-CC-DD-EE-02"']]);
    expect(writes).toContainEqual([SET_ASIDE_STORED_MAC_SQL, ['pws-0000000000000004', '"aa:bb:cc:dd:ee:01g"']]);
    expect(REWRITE_STORED_MAC_SQL).toContain("metadata->'mac' = $3::jsonb");
    expect(SET_ASIDE_STORED_MAC_SQL).toContain("metadata->'mac' = $2::jsonb");
    expect(c.calls[c.calls.length - 1][0]).toBe('COMMIT');
  });

  it('a value that is not a MAC on a claimed or on-chain station is reported and left unchanged', async () => {
    const plan = planStationMacNormalization(rows, new Set(['pws-0000000000000004']));
    expect(plan.setAside).toEqual([]);
    expect(plan.locked).toEqual(['pws-0000000000000004']);
    expect(plan.rewrite).toHaveLength(3);
    // Applied with the claim tables present: no set-aside write for the locked station.
    const calls: Array<[string, unknown[] | undefined]> = [];
    const c = {
      async query(sql: string, params?: unknown[]) {
        calls.push([sql, params]);
        if (sql === SELECT_STORED_MACS_SQL) return { rows: read };
        if (sql === CLAIM_TABLES_EXIST_SQL) return { rows: [{ claims: true, chain: true }] };
        if (sql === SELECT_CLAIMED_STATIONS_SQL) return { rows: [{ station_id: 'pws-0000000000000004' }] };
        if (sql === SELECT_ON_CHAIN_STATIONS_SQL) return { rows: [] };
        return { rows: [], rowCount: 1 };
      },
    };
    const out = await runStationMacNormalization(c, { apply: true });
    expect(out.setAside).toBe(0);
    expect(out.plan.locked).toEqual(['pws-0000000000000004']);
    expect(calls.some(([sql]) => sql === SET_ASIDE_STORED_MAC_SQL)).toBe(false);
    expect(calls.filter(([sql]) => sql === REWRITE_STORED_MAC_SQL)).toHaveLength(3);
  });

  it.each([
    ['only the on-chain table (0045 without 0048)', { claims: false, chain: true }, SELECT_ON_CHAIN_STATIONS_SQL],
    ['only the claims table', { claims: true, chain: false }, SELECT_CLAIMED_STATIONS_SQL],
  ])('with %s, a protected station is still reported and left unchanged', async (_label, tables, sqlThatFinds) => {
    const calls: string[] = [];
    const c = {
      async query(sql: string) {
        calls.push(sql);
        if (sql === SELECT_STORED_MACS_SQL) return { rows: read };
        if (sql === CLAIM_TABLES_EXIST_SQL) return { rows: [tables] };
        if (sql === SELECT_CLAIMED_STATIONS_SQL || sql === SELECT_ON_CHAIN_STATIONS_SQL) {
          if (!(sql === SELECT_CLAIMED_STATIONS_SQL ? tables.claims : tables.chain)) throw new Error('relation does not exist');
          return { rows: sql === sqlThatFinds ? [{ station_id: 'pws-0000000000000004' }] : [] };
        }
        return { rows: [], rowCount: 1 };
      },
    };
    const out = await runStationMacNormalization(c, { apply: true });
    expect(out.plan.locked).toEqual(['pws-0000000000000004']);
    expect(out.setAside).toBe(0);
    expect(calls).not.toContain(SET_ASIDE_STORED_MAC_SQL);
  });
});
