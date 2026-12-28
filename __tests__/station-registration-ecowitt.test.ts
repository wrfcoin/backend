/**
 * Ecowitt as a live provider behind ECOWITT_INGESTION_ENABLED (default OFF).
 *
 * Every Ecowitt answer here is a recorded-shape fixture; no network, no real
 * key, no database (pools are mocks).
 */
import {
  registerStation,
  listStationCredentials,
  macHeldSql,
  isLiveIngestionProvider,
  type QueryablePool,
  type FetchLike,
} from '../server/services/station-registration-service.js';
import {
  parseEcowittDeviceList,
  ecowittLatestObservationMs,
  verifyEcowittKey,
  ecowittIngestionEnabled,
  ECOWITT_DEVICE_LIST_URL,
  ECOWITT_REAL_TIME_URL,
} from '../server/services/ecowitt-client.js';
import {
  listCollectorRoster,
  COLLECTOR_ROSTER_SQL,
  ECOWITT_COLLECTOR_ROSTER_SQL,
} from '../server/services/collector-roster.js';
import {
  ecowittProviderChecker,
  providerCheckerByProvider,
  selectReadyWebsiteRows,
  SELECT_READY_WEBSITE_STATIONS_SQL,
  SELECT_READY_WEBSITE_STATIONS_ECOWITT_SQL,
  type WebsiteExportRow,
  type ProviderChecker,
} from '../server/services/website-station-export.js';
import { encryptData } from '../server/utils/crypto.js';

const ENC_KEY = 'b'.repeat(64);
const MAC = 'AA:BB:CC:DD:EE:01';
const OTHER_MAC = 'AA:BB:CC:DD:EE:02';

// The shape of an Ecowitt v3 device/list answer (values made up).
const deviceList = (macs: string[]) => ({
  code: 0,
  msg: 'success',
  time: '1765000000',
  data: {
    total: macs.length, totalPage: 1, pageNum: 1,
    list: macs.map((mac, i) => ({
      id: 1000 + i, name: `Garden ${i}`, mac, type: 1, date_zone_id: 'America/Chicago',
      createtime: 1700000000, longitude: -93.26543, latitude: 44.98765, stationtype: 'GW1100A_V2.3.1',
    })),
  },
});
const badKeyAnswer = { code: 40010, msg: 'Illegal Application_Key Parameter', time: '1765000000', data: [] };

function ecowittFetch(answer: unknown) {
  const urls: string[] = [];
  const fn = jest.fn(async (url: string) => {
    urls.push(url);
    return { ok: true, status: 200, json: async () => answer };
  }) as unknown as FetchLike;
  return { fn, urls };
}

function pool(existing?: { owner: string; metadata: Record<string, unknown> }, heldBy?: string) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const p: QueryablePool = {
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes('COUNT(*)')) return { rows: [{ n: 0 }] };
      if (sql.includes('SELECT owner_address FROM weather_stations')) return { rows: existing ? [{ owner_address: existing.owner }] : [] };
      if (sql.includes('SELECT metadata FROM weather_stations')) return { rows: existing ? [{ metadata: existing.metadata }] : [] };
      if (sql.includes('metadata->>\'mac\'') && heldBy) return { rows: [{ station_id: heldBy }] };
      return { rows: [] };
    }),
  };
  return { pool: p, calls };
}

const OWNER = '0x' + 'a'.repeat(40);
const input = (over: Record<string, unknown> = {}) => ({
  name: 'Garden', latitude: 44.98765, longitude: -93.26543, provider: 'ecowitt',
  apiKey: 'owner-api-key', appKey: 'owner-application-key', mac: MAC, elevation_meters: 250, ...over,
});

async function register(over: Record<string, unknown>, opts: { on: boolean; answer?: unknown; existing?: { owner: string; metadata: Record<string, unknown> }; heldBy?: string; stationId?: string }) {
  const f = ecowittFetch(opts.answer ?? deviceList([MAC]));
  const db = pool(opts.existing, opts.heldBy);
  const result = await registerStation(
    input({ ...(opts.stationId ? { stationId: opts.stationId } : {}), ...over }),
    OWNER,
    { pool: db.pool, fetchFn: f.fn, encryptionKey: ENC_KEY },
    () => 'abc123',
    { ecowittEnabled: opts.on },
  );
  return { result, urls: f.urls, calls: db.calls };
}

describe('Ecowitt switch', () => {
  it('reads only the exact string "true"', () => {
    expect(ecowittIngestionEnabled({})).toBe(false);
    expect(ecowittIngestionEnabled({ ECOWITT_INGESTION_ENABLED: '1' })).toBe(false);
    expect(ecowittIngestionEnabled({ ECOWITT_INGESTION_ENABLED: 'true' })).toBe(true);
    expect(isLiveIngestionProvider('ecowitt')).toBe(false);
    expect(isLiveIngestionProvider('ecowitt', { ecowittEnabled: true })).toBe(true);
    expect(isLiveIngestionProvider('davis', { ecowittEnabled: true })).toBe(false);
  });
});

describe('registerStation with provider ecowitt', () => {
  it('switch OFF: unchanged pending registration, no Ecowitt call, no key stored, MAC refused', async () => {
    const withMac = await register({}, { on: false });
    expect(withMac.result.status).toBe(422);
    expect(withMac.result.body.error).toBe('MAC_PROVIDER_UNVERIFIED');
    const noMac = await register({ mac: undefined }, { on: false });
    expect(noMac.result.status).toBe(201);
    expect(noMac.result.body.ingestionStatus).toBe('pending');
    expect(noMac.urls).toHaveLength(0);
    expect(noMac.calls.some((c) => c.sql.includes('station_provider_credentials'))).toBe(false);
  });

  it('switch ON: checks the keys with Ecowitt (never Ambient), binds the MAC, stores the keys encrypted as ecowitt', async () => {
    const { result, urls, calls } = await register({}, { on: true });
    expect(result.status).toBe(201);
    expect(result.body.ingestionStatus).toBe('active');
    expect(result.body.provider).toBe('ecowitt');
    expect(urls).toHaveLength(1); // the device list only (an elevation was given, so no DEM lookup)
    expect(urls[0].startsWith(`${ECOWITT_DEVICE_LIST_URL}?`)).toBe(true);
    expect(urls[0]).toContain('application_key=owner-application-key');
    expect(urls[0]).toContain('api_key=owner-api-key');
    expect(urls.some((u) => u.includes('ambientweather'))).toBe(false);
    const cred = calls.find((c) => c.sql.includes('INSERT INTO station_provider_credentials'));
    expect(cred).toBeDefined();
    expect(cred!.params[1]).toBe('ecowitt');
    // Stored encrypted: no plaintext key in any parameter.
    expect(JSON.stringify(cred!.params)).not.toContain('owner-api-key');
    expect(JSON.stringify(cred!.params)).not.toContain('owner-application-key');
    // The response never echoes a key or the MAC.
    expect(JSON.stringify(result.body)).not.toMatch(/owner-api-key|owner-application-key|AA:BB/i);
  });

  it('switch ON: a MAC not on the owner\'s Ecowitt account is refused', async () => {
    const { result } = await register({}, { on: true, answer: deviceList([OTHER_MAC]) });
    expect(result.status).toBe(422);
    expect(result.body.error).toBe('PROVIDER_MAC_NOT_ON_ACCOUNT');
  });

  it('switch ON: a bad key (Ecowitt answers 200 with a non-zero code) is refused', async () => {
    const { result } = await register({}, { on: true, answer: badKeyAnswer });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('INVALID_PROVIDER_KEY');
  });

  it('switch ON: only one of the two keys is refused before any network call', async () => {
    const { result, urls } = await register({ appKey: '' }, { on: true });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('INVALID_PROVIDER_KEY');
    expect(urls).toHaveLength(0);
  });

  it('switch ON: a MAC with no keys cannot be claimed', async () => {
    const { result } = await register({ apiKey: '', appKey: '' }, { on: true });
    expect(result.status).toBe(422);
    expect(result.body.error).toBe('PROVIDER_MAC_NOT_ON_ACCOUNT');
  });

  it('switch ON: a multi-device account without a picked MAC must pick one', async () => {
    const { result } = await register({ mac: undefined }, { on: true, answer: deviceList([MAC, OTHER_MAC]) });
    expect(result.status).toBe(422);
    expect(result.body.error).toBe('PROVIDER_MAC_REQUIRED');
  });

  it('switch ON: a device already held by an active Ambient station is refused (one device, one station)', async () => {
    const { result, calls } = await register({}, { on: true, heldBy: 'pws-0000000000000001' });
    expect(result.status).toBe(409);
    expect(result.body.error).toBe('MAC_TAKEN');
    const held = calls.find((c) => c.sql.includes('metadata->>\'mac\''));
    expect(held!.sql).toContain('IN (\'ambient\', \'ecowitt\')');
  });

  it('switch ON: an existing Ambient station cannot be switched to Ecowitt (and back)', async () => {
    const toEcowitt = await register({}, { on: true, stationId: 'pws-x', existing: { owner: OWNER, metadata: { provider: 'ambient', mac: MAC } } });
    expect(toEcowitt.result.status).toBe(409);
    expect(toEcowitt.result.body.error).toBe('PROVIDER_CHANGE_REFUSED');
    const legacyUntagged = await register({}, { on: true, stationId: 'pws-x', existing: { owner: OWNER, metadata: { mac: MAC } } });
    expect(legacyUntagged.result.body.error).toBe('PROVIDER_CHANGE_REFUSED');
    const toAmbient = await register(
      { provider: 'ambient', ambientApiKey: 'k', ambientAppKey: 'a' },
      { on: true, stationId: 'pws-x', answer: [{ macAddress: MAC }], existing: { owner: OWNER, metadata: { provider: 'ecowitt', mac: MAC } } },
    );
    expect(toAmbient.result.body.error).toBe('PROVIDER_CHANGE_REFUSED');
  });

  it('switch OFF: the MAC query is exactly the historical Ambient-only text', () => {
    expect(macHeldSql(['ambient'])).toBe(`SELECT station_id FROM weather_stations
          WHERE regexp_replace(lower(btrim(metadata->>'mac')), '[^0-9a-f]', '', 'g') = $1 AND is_active = true
            AND lower(btrim(COALESCE(metadata->>'provider', 'ambient'))) = 'ambient'
            AND station_id <> $2 LIMIT 1`);
  });
});

describe('Ecowitt answers', () => {
  it('parses a device list, keeps coordinates only in range, model printable only', () => {
    const devices = parseEcowittDeviceList(deviceList([MAC]))!;
    expect(devices).toEqual([{ name: 'Garden 0', mac: MAC, latitude: 44.98765, longitude: -93.26543, model: 'GW1100A_V2.3.1' }]);
    const odd = parseEcowittDeviceList({ code: '0', data: { list: [{ mac: MAC, latitude: '95', longitude: 'x', stationtype: 'bad\u0000' }] } })!;
    expect(odd[0]).toMatchObject({ latitude: null, longitude: null, model: null, name: MAC });
  });

  it('an empty account is [] and a failure is null', () => {
    expect(parseEcowittDeviceList({ code: 0, msg: 'success', data: [] })).toEqual([]);
    expect(parseEcowittDeviceList(badKeyAnswer)).toBeNull();
    expect(parseEcowittDeviceList([])).toBeNull();
    expect(parseEcowittDeviceList({ code: 0, data: { list: 'nope' } })).toBeNull();
  });

  it('verifyEcowittKey reports an empty account and swallows a thrown error that could hold the URL', async () => {
    const empty = await verifyEcowittKey(ecowittFetch({ code: 0, data: [] }).fn, 'app', 'api');
    expect(empty).toMatchObject({ valid: false, emptyAccount: true });
    const thrower = jest.fn(async (url: string) => { throw new Error(`failed ${url}`); }) as unknown as FetchLike;
    const failed = await verifyEcowittKey(thrower, 'app-secret', 'api-secret');
    expect(JSON.stringify(failed)).not.toContain('secret');
    expect(failed.valid).toBe(false);
  });

  it('latest observation time is the newest per-value stamp', () => {
    const answer = {
      code: 0, msg: 'success', time: '1765000999',
      data: {
        outdoor: { temperature: { time: '1765000100', unit: '℃', value: '3.1' }, humidity: { time: '1765000160', unit: '%', value: '80' } },
        pressure: { relative: { time: '1765000130', unit: 'hPa', value: '1012.0' } },
      },
    };
    expect(ecowittLatestObservationMs(answer, 1765000160 * 1000)).toBe(1765000160 * 1000);
    expect(ecowittLatestObservationMs({ code: 0, data: [] })).toBeNull();
    expect(ecowittLatestObservationMs(badKeyAnswer)).toBeNull();
  });
});

describe('collector roster for Ecowitt', () => {
  const rosterRow = (over: Record<string, unknown> = {}) => {
    const api = encryptData('owner-api-key', ENC_KEY);
    const app = encryptData('owner-application-key', ENC_KEY);
    return {
      station_id: 'pws-0123456789abcdef', owner_address: OWNER, latitude: 44.98765, longitude: -93.26543,
      metadata: { mac: MAC.toLowerCase(), provider: 'ecowitt', hardware: 'GW1100' },
      encrypted_api_key: api.encrypted, key_iv: api.iv, key_tag: api.tag,
      encrypted_app_key: app.encrypted, app_iv: app.iv, app_tag: app.tag, ...over,
    };
  };

  it('reads Ecowitt keys only for stations tagged ecowitt and labels entries ecowitt', async () => {
    const seen: string[] = [];
    const roster = await listCollectorRoster({ query: async (sql) => { seen.push(sql); return { rows: [rosterRow()] }; } }, ENC_KEY, 'ecowitt');
    expect(seen[0]).toBe(ECOWITT_COLLECTOR_ROSTER_SQL);
    expect(ECOWITT_COLLECTOR_ROSTER_SQL).toContain('c.provider = \'ecowitt\'');
    expect(ECOWITT_COLLECTOR_ROSTER_SQL).toContain('lower(btrim(w.metadata->>\'provider\')) = \'ecowitt\'');
    expect(roster.provider).toBe('ecowitt');
    expect(roster.stations[0]).toMatchObject({ provider: 'ecowitt', mac: MAC, latitude: 45, longitude: -93.3, apiKey: 'owner-api-key', appKey: 'owner-application-key' });
  });

  it('the Ambient roster is unchanged: same SQL, no provider field on the answer', async () => {
    const seen: string[] = [];
    const roster = await listCollectorRoster({ query: async (sql) => { seen.push(sql); return { rows: [] }; } }, ENC_KEY);
    expect(seen[0]).toBe(COLLECTOR_ROSTER_SQL);
    expect(COLLECTOR_ROSTER_SQL).toContain('c.provider = \'ambient\'');
    expect(Object.keys(roster)).toEqual(['version', 'stations', 'skipped']);
  });

  it('the legacy credentials list returns Ambient keys only (an Ecowitt key never reaches the Ambient collector)', async () => {
    const seen: string[] = [];
    await listStationCredentials({ query: async (sql: string) => { seen.push(sql); return { rows: [] }; } }, ENC_KEY);
    expect(seen[0]).toContain('WHERE c.provider = \'ambient\'');
  });
});

describe('website export with Ecowitt stations', () => {
  const NOW = 1_800_000_000_000;
  const row = (over: Partial<WebsiteExportRow> = {}): WebsiteExportRow => ({
    stationId: 'pws-0123456789abcdef', ownerAddress: OWNER, ownerPubkey: 'p', ownershipSignature: 's',
    stationOwnerAddress: OWNER, isActive: true, latitude: 45, longitude: -93.3, mac: 'aa-bb-cc-dd-ee-01', provider: 'ecowitt',
    credentials: { encryptedApiKey: 'enc:API', keyIv: 'iv', keyTag: 'tag', encryptedAppKey: 'enc:APP', appIv: 'iv', appTag: 'tag' },
    ...over,
  });
  function checker(answer: unknown, status = 200) {
    const urls: string[] = [];
    const check = ecowittProviderChecker({
      fetchFn: async (url) => { urls.push(url); return { ok: status === 200, status, text: async () => JSON.stringify(answer) }; },
      decrypt: (v) => v.encrypted.replace('enc:', 'secret-'),
      sleep: async () => undefined,
      now: () => NOW,
    });
    return { check, urls };
  }
  const realTime = (minutesAgo: number) => ({
    code: 0, msg: 'success', data: { outdoor: { temperature: { time: String(Math.floor((NOW - minutesAgo * 60_000) / 1000)), unit: '℃', value: '3' } } },
  });

  it('fresh reading: asks device/real_time for the bound MAC with the station\'s own keys, metric units', async () => {
    const { check, urls } = checker(realTime(7));
    await expect(check(row())).resolves.toEqual({ kind: 'fresh', ageMinutes: 7 });
    expect(urls[0].startsWith(`${ECOWITT_REAL_TIME_URL}?`)).toBe(true);
    expect(urls[0]).toContain('application_key=secret-APP');
    expect(urls[0]).toContain('api_key=secret-API');
    expect(urls[0]).toContain(`mac=${encodeURIComponent(MAC)}`);
    expect(urls[0]).toContain('temp_unitid=1');
  });

  it('old, missing or future readings are stale; error codes and HTTP errors are unreachable', async () => {
    await expect(checker(realTime(60 * 25)).check(row())).resolves.toEqual({ kind: 'stale' });
    await expect(checker({ code: 0, data: [] }).check(row())).resolves.toEqual({ kind: 'stale' });
    await expect(checker(realTime(-60)).check(row())).resolves.toEqual({ kind: 'stale' });
    await expect(checker(badKeyAnswer).check(row())).resolves.toEqual({ kind: 'unreachable' });
    await expect(checker(realTime(1), 500).check(row())).resolves.toEqual({ kind: 'unreachable' });
  });

  it('an ancillary sensor or an unusable outdoor value cannot qualify a station for export', async () => {
    const current = realTime(1).data.outdoor.temperature;
    for (const data of [
      { ...realTime(1500).data, indoor: { temperature: current } },
      { outdoor: { temperature: { ...current, value: null } } },
      { outdoor: { temperature: { ...current, unit: 'unknown' } } },
      { rainfall: { hourly: { ...current, unit: 'mm' } } },
    ]) {
      await expect(checker({ code: 0, data }).check(row())).resolves.toEqual({ kind: 'stale' });
    }
  });

  it('ignores future fields while keeping usable measurements and the 24-hour reporting limit', async () => {
    await expect(checker(realTime(-1)).check(row())).resolves.toEqual({ kind: 'stale' });
    const mixed = { ...realTime(12).data, pressure: { relative: { time: String(NOW / 1000 + 1), unit: 'hPa', value: '1000' } } };
    await expect(checker({ code: 0, data: mixed }).check(row())).resolves.toEqual({ kind: 'fresh', ageMinutes: 12 });
    await expect(checker(realTime(1440)).check(row())).resolves.toEqual({ kind: 'fresh', ageMinutes: 1440 });
    await expect(checker(realTime(1441)).check(row())).resolves.toEqual({ kind: 'stale' });
  });

  it('the dispatcher sends Ecowitt rows to Ecowitt and everything else to Ambient', async () => {
    const ambient: ProviderChecker = jest.fn(async () => ({ kind: 'fresh' as const, ageMinutes: 1 }));
    const ecowitt: ProviderChecker = jest.fn(async () => ({ kind: 'fresh' as const, ageMinutes: 2 }));
    const both = providerCheckerByProvider({ ambient, ecowitt });
    await expect(both(row())).resolves.toEqual({ kind: 'fresh', ageMinutes: 2 });
    await expect(both(row({ provider: undefined }))).resolves.toEqual({ kind: 'fresh', ageMinutes: 1 });
    await expect(providerCheckerByProvider({ ambient })(row())).resolves.toEqual({ kind: 'unreachable' });
  });

  it('switch OFF uses the historical SQL; ON joins each station\'s own provider\'s keys', async () => {
    const seen: string[] = [];
    const p = { query: async (sql: string) => { seen.push(sql); return { rows: [{ station_id: 'x', provider: 'ecowitt' }] }; } };
    const off = await selectReadyWebsiteRows(p, 5);
    const on = await selectReadyWebsiteRows(p, 5, [], { ecowittEnabled: true });
    expect(seen[0]).toBe(SELECT_READY_WEBSITE_STATIONS_SQL);
    expect(seen[1]).toBe(SELECT_READY_WEBSITE_STATIONS_ECOWITT_SQL);
    expect(SELECT_READY_WEBSITE_STATIONS_ECOWITT_SQL).not.toBe(SELECT_READY_WEBSITE_STATIONS_SQL);
    expect(SELECT_READY_WEBSITE_STATIONS_ECOWITT_SQL).toContain('c.provider IN (\'ambient\', \'ecowitt\')');
    expect(SELECT_READY_WEBSITE_STATIONS_ECOWITT_SQL).toContain('AS provider');
    expect(off[0].provider).toBeUndefined();
    expect(on[0].provider).toBe('ecowitt');
  });
});

describe('review fixes (Codex CHANGES on #130)', () => {
  it('a NEW Ecowitt station with no keys is refused, not registered as active', async () => {
    const { result } = await register({ apiKey: '', appKey: '', mac: undefined }, { on: true });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('INVALID_PROVIDER_KEY');
  });

  it('a metadata-only edit of the owner\'s own verified Ecowitt station still works without keys', async () => {
    const { result, urls } = await register(
      { apiKey: '', appKey: '', mac: undefined, name: 'Renamed' },
      { on: true, stationId: 'pws-x', existing: { owner: OWNER, metadata: { provider: 'ecowitt', mac: MAC, ingestionStatus: 'active' } } },
    );
    expect(result.status).toBe(201);
    expect(result.body.ingestionStatus).toBe('active');
    expect(urls).toHaveLength(0);
  });

  it('a stalled device-list answer times out instead of holding the request', async () => {
    const stalled = jest.fn((_url: string, init?: { signal?: globalThis.AbortSignal }) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as unknown as FetchLike;
    const started = Date.now();
    const res = await verifyEcowittKey(stalled, 'app', 'api', { timeoutMs: 50 });
    expect(res.valid).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('a device-list body over the cap is refused without parsing', async () => {
    // A valid device list padded past the cap: only the cap can refuse it.
    const body = JSON.stringify(deviceList([MAC])) + ' '.repeat(2048);
    const big = jest.fn(async () => ({
      ok: true, status: 200,
      json: async () => JSON.parse(body),
      text: async () => body,
    })) as unknown as FetchLike;
    const res = await verifyEcowittKey(big, 'app', 'api', { maxBytes: 1024 });
    expect(res.valid).toBe(false);
  });

  it('devices on later pages are found (bounded pagination)', async () => {
    const pages = [
      { code: 0, data: { total: 2, totalPage: 2, pageNum: 1, list: [{ mac: OTHER_MAC, name: 'p1' }] } },
      { code: 0, data: { total: 2, totalPage: 2, pageNum: 2, list: [{ mac: MAC, name: 'p2' }] } },
    ];
    const urls: string[] = [];
    const paged = jest.fn(async (url: string) => {
      urls.push(url);
      const page = Number(new URL(url).searchParams.get('page'));
      return { ok: true, status: 200, json: async () => pages[page - 1] };
    }) as unknown as FetchLike;
    const res = await verifyEcowittKey(paged, 'app', 'api');
    expect(res.valid).toBe(true);
    expect(res.devices.map((d) => d.mac)).toEqual([OTHER_MAC, MAC]);
    expect(urls).toHaveLength(2);
  });

  it('pagination stops at the page cap even if the provider claims more pages', async () => {
    let calls = 0;
    const endless = jest.fn(async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { totalPage: 1000, list: [{ mac: MAC }] } }) };
    }) as unknown as FetchLike;
    await verifyEcowittKey(endless, 'app', 'api');
    expect(calls).toBeLessThanOrEqual(5);
  });
});
