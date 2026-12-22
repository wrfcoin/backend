/**
 * What a station actually measured, for one observation item from the node.
 *
 * A phone that has only a barometer still signs five fields (shared/commit-reveal-hash.ts
 * `buildCanonicalReading`), so its temperature, humidity, wind and rain arrive as 0. Rule: when all four
 * are 0 in one reading of a phone station (`mob-` ids, minted only by the phone registration), the four are
 * "not measured". If any of them is not 0 the phone measured and the reading counts as it is. Weather
 * stations are never affected: their 0 °C is a reading.
 *
 * The node sees the signed reading and says so in `phone_filler`. Older nodes do not, and they also hide a
 * phone's wind, rain and humidity (their parser does not know those field names). For them a phone
 * temperature of exactly 0 with nothing else visible is taken as filler: no reading rather than a false one.
 */
import { isReservedMobileStationId } from '../../shared/mobile-station-messages.js';

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {});
const notZero = (v: unknown) => typeof v === 'number' && v !== 0;

export function isPhoneFiller(stationId: unknown, item: { values?: unknown; display_values?: unknown; phone_filler?: unknown }): boolean {
  if (!isReservedMobileStationId(stationId)) return false;
  if (typeof item.phone_filler === 'boolean') return item.phone_filler;
  const v = obj(item.values);
  return v.temperature_c === 0
    && ![v.humidity_percent, obj(item.display_values).humidity_percent, v.wind_speed_ms, v.precipitation_mm].some(notZero);
}

/** The item unchanged, or for phone filler the same item with only its pressure. */
export function measuredItem<T>(stationId: string, item: T): T {
  if (!item || typeof item !== 'object' || !isPhoneFiller(stationId, item)) return item;
  const { display_values: _filler, ...rest } = item as Record<string, unknown>;
  return { ...rest, values: { pressure_hpa: obj(rest.values).pressure_hpa ?? null } } as T;
}
