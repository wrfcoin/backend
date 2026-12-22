/**
 * Humidity and dew point of one chain observation, for pages that SHOW a reading.
 *
 * Collector stations commit them under names core4's shared parser does not know, so the item's
 * `values` has null for both; newer nodes return them beside it in `display_values`. Scoring reads
 * `values` only (observed-verification.ts, the core4 forecast kit): never use this there. Older
 * nodes send no `display_values`: then this is what `values` has.
 */
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {});

export function displayHumidityAndDewpoint(item: Record<string, unknown>): { humidityPct: number | null; dewpointC: number | null } {
  const values = obj(item.values);
  const display = obj(item.display_values);
  const humidity = num(values.humidity_percent) ?? num(display.humidity_percent);
  return {
    humidityPct: humidity !== null && humidity >= 0 && humidity <= 100 ? humidity : null,
    dewpointC: num(values.dewpoint_c) ?? num(display.dewpoint_c),
  };
}

/** A dew point above the air temperature cannot be shown as a fact; 0.2 allows for rounding of both. */
export function plausibleDewpoint(dewpointC: number | null, temperatureC: number | null): number | null {
  return dewpointC !== null && temperatureC !== null && dewpointC > temperatureC + 0.2 ? null : dewpointC;
}
