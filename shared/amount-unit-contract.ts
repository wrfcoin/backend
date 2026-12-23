import { WRF_DECIMALS, WRF_UNITS_PER_COIN } from './currency.js';

/** Availability describes the whole recent window; per-entry reward evidence still applies. */
export function stationEarningsUnits(available: boolean) {
  return {
    denomination: 'WRF',
    baseUnitDecimals: WRF_DECIMALS,
    baseUnitsPerUnit: WRF_UNITS_PER_COIN.toString(),
    available,
    fields: {
      'earnings[].amountBaseUnits': 'base_units',
      'earnings[].amountWrf': 'display_units',
      'totals.rewardedBaseUnits': 'base_units',
      'totals.rewardedWrf': 'display_units',
    },
  };
}

/**
 * Station reward trail (owner ruling 2026-11-19): each reading's own reward amount, on its eligible and
 * settled steps. Per reading only; the body carries no total.
 */
export function stationRewardTrailUnits() {
  return {
    denomination: 'WRF',
    baseUnitDecimals: WRF_DECIMALS,
    baseUnitsPerUnit: WRF_UNITS_PER_COIN.toString(),
    available: true,
    fields: {
      'readings[].trail.eligible.amount.baseUnits': 'base_units',
      'readings[].trail.eligible.amount.wrf': 'display_units',
      'readings[].trail.settled.amount.baseUnits': 'base_units',
      'readings[].trail.settled.amount.wrf': 'display_units',
    },
  };
}

/**
 * Public leaderboard per-row earnings (S55, owner ruling 2026-10-03): lifetime
 * contribution_rewards.real_paid read from core4 per address. `available` is true
 * only when every row carries a node-proven amount.
 */
export function leaderboardEarningsUnits(available: boolean) {
  return {
    denomination: 'WRF',
    baseUnitDecimals: WRF_DECIMALS,
    baseUnitsPerUnit: WRF_UNITS_PER_COIN.toString(),
    available,
    fields: {
      'entries[].earningsBaseUnits': 'base_units',
      'entries[].earningsWrf': 'display_units',
    },
  };
}

/** The `token_address` of a treasury row in the network's own coin. Totals count only these rows. */
export const TREASURY_NATIVE_ASSET = 'WRF';

/** A PostgreSQL numeric as text, every digit kept, with at least the 8 decimals the API always showed. */
export function treasuryAmountText(value: unknown): string {
  const text = String(value ?? '0');
  if (!/^-?\d+(\.\d+)?$/.test(text)) throw new Error('unexpected treasury amount');
  const [whole, fraction = ''] = text.split('.');
  return `${whole}.${fraction.replace(/0+$/, '').padEnd(8, '0')}`;
}

/** Generic token-address ledger aggregates cannot establish a denomination or scale. */
export function treasuryAmountUnits(fields: string[]) {
  return {
    denomination: null,
    baseUnitDecimals: null,
    baseUnitsPerUnit: null,
    available: false,
    reason: 'treasury_units_not_established',
    fields: Object.fromEntries(fields.map(field => [field, 'unknown'])),
  };
}
