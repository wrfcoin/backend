/**
 * A phone reading whose temperature, humidity, wind and rain are all 0 carries filler: no page, score or
 * daily archive may take them as readings. If any of the four is not 0 the phone measured, and 0 °C from
 * a weather station always counts. All stations and values are invented.
 */
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from '@jest/globals';
import { measuredItem } from '../server/utils/measured-values.js';
import { createChainTailReader } from '../server/services/chain-station-tail.js';
import { hourlyTruth, scoreForecast, stationReadings } from '../server/services/forecast-verification/observed-verification.js';
import { readStationDay } from '../server/services/bucket-forecast/bucket-settle-job.js';
import { aggregateDailyReleases, createChainObservationsReader } from '../server/services/weather-daily-release-materializer.js';
import { createStationDetailRouter } from '../server/routes/station-detail-routes.js';
import { createPublicStationHistoryRouter } from '../server/routes/public-station-history-routes.js';
import { stationAlias } from '../server/utils/station-alias.js';

const PHONE = 'mob-example0000000000000001';
const WEATHER = 'PWS-EXAMPLE-01';
const DAY = 1_790_035_200 - (1_790_035_200 % 86_400);
const FILLER = { temperature_c: 0, humidity_percent: 0, pressure_hpa: 1001.2, wind_speed_ms: 0, precipitation_mm: 0, dewpoint_c: null };

/** One reading a block, a block every 10 minutes from DAY, all five fields 0 except pressure. */
const item = (stationId: string, height: number): any => ({
  commit_id: height.toString(16).padStart(64, '0'), station_id: stationId, height, observed_at: DAY + height * 600 - 60,
  values: { ...FILLER }, display_values: { humidity_percent: 0, dewpoint_c: null },
  provenance_class: 'real', attestation: { approvals: 2, has_quorum: true },
});
const TIP = 200;
function node(stationId: string, values: Record<string, unknown> = {}) {
  return async (path: string, arg: any = {}): Promise<any> => {
    const q = arg.query ?? arg;
    const ok = (data: unknown) => ({ ok: true, status: 200, payload: { ok: true, data } });
    if (path === '/blockchain') return ok({ height: TIP });
    const block = /^\/chain\/block\/(\d+)$/.exec(path);
    if (block) return ok({ height: Number(block[1]), timestamp: new Date((DAY + Number(block[1]) * 600) * 1000).toISOString() });
    const after = Number(q.after ?? 0);
    const to = Math.min(TIP, after + 64);
    const items = Array.from({ length: to - after }, (_, i) => { const it = item(stationId, after + 1 + i); return { ...it, values: { ...it.values, ...values } }; }).slice(0, Number(q.limit ?? 50));
    return ok({ items, next_after: to, next_offset: 0, has_more: to < TIP, chain_height: TIP });
  };
}

/** The same reading from a phone that really measured something, or as a node with its own verdict sends it. */
const reading = (values: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ ...item(PHONE, 1), values: { ...FILLER, ...values }, ...extra });

describe('what counts as phone filler', () => {
  const dropped = { ...item(PHONE, 1), values: { pressure_hpa: 1001.2 }, display_values: undefined };
  it('temperature, wind, rain and humidity all 0 from a phone: only the pressure is left', () => {
    const phone = item(PHONE, 1);
    expect(measuredItem(PHONE, phone)).toEqual(dropped);
    expect(measuredItem(' MOB-X', phone)).toEqual(dropped);
    expect(phone.values).toEqual(FILLER); // the input is not changed
  });
  it.each([
    ['a real temperature', reading({ temperature_c: 12.3 })],
    ['a real temperature below 0', reading({ temperature_c: -0.4 })],
    ['0 °C with humidity', reading({ humidity_percent: 71 })],
    ['0 °C with humidity only in display_values', reading({ humidity_percent: null }, { display_values: { humidity_percent: 71, dewpoint_c: null } })],
    ['0 °C with wind', reading({ wind_speed_ms: 0.4 })],
    ['0 °C with rain', reading({ precipitation_mm: 0.2 })],
    ['no temperature at all', reading({ temperature_c: null })],
    ['0 °C that the node says was measured', reading({}, { phone_filler: false })],
  ])('%s from a phone is a reading', (_name, phone) => expect(measuredItem(PHONE, phone)).toBe(phone));
  it('a node of today shows a phone only temperature and pressure: 0 there is taken as filler', () => {
    const today = reading({ humidity_percent: null, wind_speed_ms: null, precipitation_mm: null }, { display_values: undefined });
    expect(measuredItem(PHONE, today).values).toEqual({ pressure_hpa: 1001.2 });
  });
  it('a weather station is never affected, whatever it sends', () => {
    for (const id of [WEATHER, 'mobile-home-example']) {
      const weather = { ...item(id, 1), phone_filler: true };
      expect(measuredItem(id, weather)).toBe(weather);
    }
    expect(measuredItem(PHONE, null)).toBeNull();
  });
});

describe('scores', () => {
  it('forecast check: phone filler gives truth for pressure only, a measuring phone for all; 0 °C from a weather station is truth', async () => {
    const run = async (id: string, values = {}) => {
      const truth = hourlyTruth(await stationReadings(node(id, values) as any, id, 1, 60), DAY)!;
      return scoreForecast({ temperature_c: 0, humidity_pct: 0, pressure_hpa: 1000 }, truth, null, null).scoredVariables.slice().sort();
    };
    expect(await run(PHONE)).toEqual(['pressure_hpa']);
    for (const measured of [{ temperature_c: 12.3 }, { humidity_percent: 71 }]) expect(await run(PHONE, measured)).toEqual(['humidity_pct', 'pressure_hpa', 'temperature_c']);
    expect(await run(WEATHER)).toEqual(['humidity_pct', 'pressure_hpa', 'temperature_c']);
  });
  it('bucket forecasts: the day of a phone has no high (void); a 0 °C day of a weather station has one', async () => {
    expect(await readStationDay(node(PHONE) as any, PHONE, DAY, '2026-09-22')).toMatchObject({ status: 'void', highFp: null, coveredHours: 0 });
    expect(await readStationDay(node(PHONE, { temperature_c: 12.3 }) as any, PHONE, DAY, '2026-09-22')).toMatchObject({ status: 'settled', highFp: 1230n });
    expect(await readStationDay(node(PHONE, { humidity_percent: 71 }) as any, PHONE, DAY, '2026-09-22')).toMatchObject({ status: 'settled', highFp: 0n });
    expect(await readStationDay(node(WEATHER) as any, WEATHER, DAY, '2026-09-22')).toMatchObject({ status: 'settled', highFp: 0n });
  });
});

describe('the permanent daily archive', () => {
  /** One day of one square through the real reader: [station, owner, temperature, the node's verdict if it gives one]. */
  const days = async (rows: Array<[string, number, number, boolean?]>) => {
    const items = rows.map(([station_id, owner, temperature_c, phone_filler]) => ({
      commit_id: `c${owner}`, station_id, owner_address: `0x${owner}`, lat_e1: 100, lon_e1: -1400, height: 10, temperature_c,
      block_timestamp: '2026-10-01T12:00:00Z', observed_at: Date.parse('2026-10-01T11:55:00Z') / 1000, provenance_class: 'real', has_quorum: true,
      ...(phone_filler === undefined ? {} : { phone_filler }),
    }));
    const text = JSON.stringify({ data: { items, next_after: 10, next_offset: 0, has_more: false, chain_height: 100, settled_height: 100, settled_block_timestamp: '2026-10-03T00:00:00Z' } });
    const page = await createChainObservationsReader('http://node.invalid', 't', (async () => ({ status: 200, text: async () => text })) as any)({ after: 0, offset: 0, limit: 100 });
    expect(page.items).toHaveLength(rows.length); // left out of the sums only: the scan still moves past it
    return aggregateDailyReleases(page.items, '2026-10-02', 100);
  };
  const four: Array<[string, number, number]> = [1, 2, 3, 4].map((o) => [`PWS-EXAMPLE-0${o}`, o, 20]);
  it('neither the temperature nor the owner of phone filler counts', async () => {
    const suppressed = [expect.objectContaining({ minC: null, countBucket: null })]; // four owners are too few
    expect(await days([...four, [PHONE, 5, 0]])).toEqual(suppressed);
    expect(await days([...four, [PHONE, 5, 0, true]])).toEqual(suppressed);
  });
  it('a phone that measured counts, and so does 0 °C from a weather station', async () => {
    expect(await days([...four, [PHONE, 5, 12.5]])).toMatchObject([{ minC: 12.5, maxC: 20 }]);
    expect(await days([...four, [PHONE, 5, 0, false]])).toMatchObject([{ minC: 0, maxC: 20 }]);
    expect(await days([...four, ['PWS-EXAMPLE-05', 5, 0]])).toMatchObject([{ minC: 0, maxC: 20 }]);
  });
});

describe('pages', () => {
  const nothing = { temperatureC: null, humidityPct: null, windSpeedMs: null, precipitationMm: null, dewpointC: null, pressureHpa: 1001.2 };
  const zeros = { temperatureC: 0, humidityPct: 0, windSpeedMs: 0, precipitationMm: 0, pressureHpa: 1001.2 };

  it('the newest-readings reader behind the station page, compare card and reading check', async () => {
    const latest = async (id: string) => {
      const tail = await createChainTailReader({ fetchCore4Json: node(id) as any, readerToken: () => 't' }).latest(id);
      return tail.kind === 'ok' ? tail.items[0].values : tail;
    };
    expect(await latest(PHONE)).toEqual({ pressure_hpa: 1001.2 });
    expect(await latest(WEATHER)).toEqual(FILLER);
  });
  it.each([['newest', ''], ['paged', '&after=1']])('station observations, %s', async (_name, extra) => {
    const read = async (id: string) => {
      const app = express();
      app.use('/api', createStationDetailRouter({ db: { execute: async () => ({ rows: [] }) }, fetchCore4Json: node(id), readerToken: () => 't', isAuthenticated: () => true } as any));
      return (await request(app).get(`/api/stations/${id}/observations?limit=1${extra}`)).body.observations[0];
    };
    expect(await read(PHONE)).toMatchObject({ ...nothing, displayHumidityPct: null });
    expect(await read(WEATHER)).toMatchObject(zeros);
  });
  it('public station history', async () => {
    const saved = process.env.PUBLIC_STATION_HISTORY_READ_ENABLED;
    process.env.PUBLIC_STATION_HISTORY_READ_ENABLED = 'true';
    try {
      const read = async (id: string) => {
        const app = express();
        app.use('/h', createPublicStationHistoryRouter({
          fetchCore4Json: node(id) as any, readerToken: () => 't', rateLimit: (_q: any, _s: any, next: any) => next(),
          query: async (sql: string) => (sql.includes('sha256') ? [{ station_id: id }] : []),
        } as any));
        return (await request(app).get(`/h/${stationAlias(id)}?fromHeight=1&toHeight=2`)).body.observations[0];
      };
      expect(await read(PHONE)).toMatchObject(nothing);
      expect(await read(WEATHER)).toMatchObject(zeros);
    } finally {
      if (saved === undefined) delete process.env.PUBLIC_STATION_HISTORY_READ_ENABLED; else process.env.PUBLIC_STATION_HISTORY_READ_ENABLED = saved;
    }
  });
});
