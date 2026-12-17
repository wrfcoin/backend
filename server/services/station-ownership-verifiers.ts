/**
 * The brand ownership checks automatic website registration uses, one per
 * provider name (`weather_stations.metadata.provider`, `ambient` when absent).
 *
 * Each brand implements the same `ProviderChecker` the operator export uses:
 * with the station's stored device id and its own (encrypted) brand
 * credentials, ask the brand whether that device is on the account those
 * credentials open and when it last reported. `fresh` is the only answer that
 * lets a station be registered automatically. A brand that is not listed here
 * simply keeps using the manual batch.
 *
 * To add a brand: implement its checker next to its client and add one entry
 * below. Nothing else in the automatic path names a brand.
 */
import {
  ambientProviderChecker,
  cappedProviderFetch,
  resolveProviderMinIntervalMs,
  type ProviderChecker,
} from './website-station-export.js';
import { decryptData } from '../utils/crypto.js';

export interface OwnershipVerifierDeps {
  /** 64 hex: the key provider credentials are stored under (API_KEY_ENCRYPTION_KEY). */
  encryptionKey: string;
  fetchImpl?: typeof globalThis.fetch;
  minIntervalMs?: string;
}

export function defaultOwnershipVerifiers(deps: OwnershipVerifierDeps): Map<string, ProviderChecker> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const shared = {
    fetchFn: cappedProviderFetch((url, init) => fetchImpl(url, init) as any),
    decrypt: (value: { encrypted: string; iv: string; tag: string }) => decryptData(value, deps.encryptionKey),
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    minIntervalMs: resolveProviderMinIntervalMs(deps.minIntervalMs),
  };
  return new Map<string, ProviderChecker>([
    ['ambient', ambientProviderChecker(shared)],
  ]);
}
