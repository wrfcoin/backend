/**
 * Humidity and dew point recovered for showing (core4 `display_values`) reach the pages that show a
 * reading and never the forecast check, which scores against the chain's `values`. Rows are shaped
 * like the node's answer for a collector station; every value is invented.
 */
import { describe, expect, it } from '@jest/globals';
import { displayHumidityAndDewpoint, plausibleDewpoint } from '../server/utils/display-values.js';
import { hourlyTruth, scoreForecast, stationReadings } from '../server/services/forecast-verification/observed-verification.js';
import { readingFromItem } from '../server/services/station-compare.js';
import { readingFromTailItem } from '../server/services/station-compare-history.js';
import { checkReadings } from '../server/services/station-reading-check.js';

const HOUR = 1_790_002_800;
const item = (i: number, display?: Record<string, unknown>): any => ({
  commit_id: `c${i}`, station_id: 'PWS-EXAMPLE-01', height: 100 + i, observed_at: HOUR + i * 300,
  values: { temperature_c: 10 + i / 10, humidity_percent: null, pressure_hpa: 1001.2, wind_speed_ms: 1, precipitation_mm: 0, dewpoint_c: null },
  ...(display ? { display_values: display } : {}),
  provenance_class: 'real', attestation: { approvals: 2, has_quorum: true },
});
const DISPLAY = { humidity_percent: 61, dewpoint_c: 3.1 };

describe('the forecast check is blind to display values', () => {
  it('truth and scores are identical with and without them', async () => {
    const run = async (display?: Record<string, unknown>) => {
      const items = Array.from({ length: 6 }, (_, i) => item(i, display));
      const get: any = async () => ({ ok: true, status: 200, payload: { ok: true, data: { items, next_after: 200, next_offset: 0, has_more: false } } });
      const readings = await stationReadings(get, 'PWS-EXAMPLE-01', 100, 200);
      const truth = hourlyTruth(readings, HOUR)!;
      const noaa = { issuedHour: HOUR - 21_600, validHour: HOUR, temperatureC: 11, humidityPct: 55, source: 'nws' };
      return { readings, truth, score: scoreForecast({ temperature_c: 12, humidity_pct: 70, pressure_hpa: 1000 }, truth, noaa, null) };
    };
    const before = await run();
    expect([...before.score.scoredVariables].sort()).toEqual(['pressure_hpa', 'temperature_c']);
    expect(await run(DISPLAY)).toEqual(before);
  });
});

describe('the pages that show a reading use them', () => {
  it('compare card, hourly samples and the reading check', () => {
    expect(readingFromItem(item(0, DISPLAY))!.values).toEqual({ temperature_c: 10, humidity_pct: 61, dewpoint_c: 3.1 });
    expect(readingFromTailItem(item(0, DISPLAY))).toMatchObject({ humidityPct: 61 });
    // The compare card never compares an impossible dew point; the owner's check reports it.
    const wrong = { humidity_percent: 61, dewpoint_c: 14 };
    expect(readingFromItem(item(0, wrong))!.values).toEqual({ temperature_c: 10, humidity_pct: 61 });
    const check = checkReadings(Array.from({ length: 6 }, (_, i) => item(i, wrong)), null, HOUR + 1600);
    expect(check).toMatchObject({ status: 'ok', findings: [{ kind: 'dew_point_above_temperature', readings: 6 }] });
  });
  it('an older node without display_values: as before', () => {
    expect(displayHumidityAndDewpoint(item(0))).toEqual({ humidityPct: null, dewpointC: null });
    expect(displayHumidityAndDewpoint({ values: { humidity_percent: 80, dewpoint_c: 6.5 } })).toEqual({ humidityPct: 80, dewpointC: 6.5 });
  });
  it('the chain value wins, and nonsense is dropped', () => {
    expect(displayHumidityAndDewpoint({ values: { humidity_percent: 40, dewpoint_c: null }, display_values: DISPLAY })).toEqual({ humidityPct: 40, dewpointC: 3.1 });
    expect(displayHumidityAndDewpoint({ display_values: { humidity_percent: 300, dewpoint_c: 'x' } })).toEqual({ humidityPct: null, dewpointC: null });
    expect(displayHumidityAndDewpoint({ values: 'x', display_values: null })).toEqual({ humidityPct: null, dewpointC: null });
  });
  it('a dew point above the temperature is not shown; rounding is allowed for', () => {
    expect(plausibleDewpoint(10.2, 10.1)).toBe(10.2);
    expect(plausibleDewpoint(12, 10)).toBeNull();
    expect(plausibleDewpoint(12, null)).toBe(12);
  });
});
