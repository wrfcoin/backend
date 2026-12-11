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
 * The hex-only comparison key of a MAC: case and every non-hex character
 * dropped. For comparing values that already passed {@link macHex} (or that a
 * brand's own API returned). Its SQL twin is {@link macHexSql}.
 */
export function canonicalMac(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase().replace(/[^0-9a-f]/g, '') : '';
}

/** SQL: the {@link canonicalMac} key of a text expression (for example `metadata->>'mac'`). */
export function macHexSql(expression: string): string {
  return `regexp_replace(lower(btrim(COALESCE(${expression}, ''))), '[^0-9a-f]', '', 'g')`;
}
