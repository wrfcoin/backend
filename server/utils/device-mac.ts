import { createHmac } from 'node:crypto';

/**
 * The one MAC canonicalizer for station devices (registration, website export,
 * automatic website registration, and their SQL).
 *
 * A MAC is exactly 12 hex digits once ':' and '-' are removed. Anything else
 * (another separator, a 13th character, a letter past 'f') is not a MAC and is
 * refused where a MAC is typed in. Two spellings of one device ('AA-BB-..',
 * 'aa:bb:..', 'aabb..') always give the same 12 hex, and nothing else does.
 */

const MAC_SEPARATORS = /[:-]/g;
const MAC_HEX = /^[0-9a-f]{12}$/;

/** 12 lowercase hex digits, or null when the value is not a MAC. */
export function macHex(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const hex = value.trim().toLowerCase().replace(MAC_SEPARATORS, '');
  return MAC_HEX.test(hex) ? hex : null;
}

/** The stored form of a MAC: lowercase, colon-separated octets ('aa:bb:cc:dd:ee:ff'), or null. */
export function canonicalMacText(value: unknown): string | null {
  const hex = macHex(value);
  return hex === null ? null : hex.match(/.{2}/g)!.join(':');
}

/**
 * The stored form of a value written before MACs were checked: '.' and spaces
 * are separators too there (the collector roster has always read them so).
 * For stored values only; a typed MAC goes through {@link canonicalMacText}.
 */
export function storedMacText(value: unknown): string | null {
  return typeof value === 'string' ? canonicalMacText(value.replace(/[.\s]/g, '')) : null;
}

/** 12 hex digits of a stored value ({@link storedMacText}), or null when it is not a MAC. */
export function storedMacHex(value: unknown): string | null {
  return typeof value === 'string' ? macHex(value.replace(/[.\s]/g, '')) : null;
}

/**
 * The comparison key of a MAC: its 12 hex digits ({@link macHex}), or null when
 * the value is not a MAC. Two values are one device only when both keys are
 * non-null and equal: a malformed value never matches anything.
 * Its SQL twin for stored values is {@link macHexSql}.
 */
export function canonicalMac(value: unknown): string | null {
  return macHex(value);
}

/** True when both values are MACs of one device. */
export function sameMac(a: unknown, b: unknown): boolean {
  const ka = macHex(a);
  return ka !== null && ka === macHex(b);
}

/**
 * SQL: the {@link storedMacHex} key of a text expression (for example
 * `metadata->>'mac'`): 12 hex digits once ':', '-', '.' and whitespace are
 * removed, or NULL when the stored value is not a MAC (NULL equals nothing).
 */
export function macHexSql(expression: string): string {
  const stripped = `regexp_replace(lower(COALESCE(${expression}, '')), '[[:space:].:-]', '', 'g')`;
  return `(CASE WHEN ${stripped} ~ '^[0-9a-f]{12}$' THEN ${stripped} END)`;
}

/** Salted hash of one device (provider + 12 hex digits). The raw device id never leaves the backend. */
export function deviceHash(salt: string, provider: string, deviceId: string): string {
  return createHmac('sha256', salt).update(`${provider}:${deviceId}`).digest('hex');
}

/** Providers a website device claim can be made under (the claim hash includes the provider). */
export const CLAIM_PROVIDERS: readonly string[] = ['ambient', 'ecowitt'];

/** The claim hashes one device can have, one per provider: one physical device is one station whatever the provider. */
export function deviceClaimHashes(salt: string, deviceId: string, provider?: string): string[] {
  return [...new Set([...CLAIM_PROVIDERS, ...(provider ? [provider] : [])])].map((p) => deviceHash(salt, p, deviceId));
}

/**
 * Another station holding a website device claim on this device under any
 * provider, whatever its stored metadata says. $1 the device's claim hashes
 * ({@link deviceClaimHashes}), $2 this station.
 */
export const CLAIMED_DEVICE_ELSEWHERE_SQL = `SELECT station_id FROM website_station_device_claims
      WHERE device_hash = ANY($1::text[]) AND station_id <> $2 LIMIT 1`;

/**
 * SQL: the key a stored value had under the rule used before MACs were
 * checked (case and every non-hex character dropped), so 'aa:bb:cc:dd:ee:ffg'
 * gives 'aabbccddeeff'. Only for stations already on chain: a manual batch
 * could put such a value on chain under the device it matched then, and that
 * station keeps holding that device until a person resolves it.
 */
export function legacyMacHexSql(expression: string): string {
  return `regexp_replace(lower(COALESCE(${expression}, '')), '[^0-9a-f]', '', 'g')`;
}

/**
 * SQL condition: the stored row (alias-qualified `mac` / `mac_invalid` jsonb
 * fields of `metadata`) of an ON-CHAIN station matches device $param under the
 * pre-check rule, whether the value is still in `mac` or was moved to
 * `mac_invalid`.
 */
export function legacyOnChainMacMatchSql(metadata: string, param: string): string {
  return `(${legacyMacHexSql(`${metadata}->>'mac'`)} = ${param} OR ${legacyMacHexSql(`${metadata}->>'mac_invalid'`)} = ${param})`;
}

/** The shortest device hash salt (WEBSITE_STATION_DEVICE_HASH_SALT) any path accepts. */
export const MIN_DEVICE_HASH_SALT_LENGTH = 16;

/** One rule for the device hash salt, shared by registration and automatic registration. */
export function validDeviceHashSalt(value: unknown): value is string {
  return typeof value === 'string' && value.length >= MIN_DEVICE_HASH_SALT_LENGTH;
}

/** The JS twin of {@link legacyMacHexSql}: case and every non-hex character dropped ('' for a non-string). */
export function legacyMacHex(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase().replace(/[^0-9a-f]/g, '') : '';
}
