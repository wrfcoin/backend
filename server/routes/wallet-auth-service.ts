import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { JWT_ISSUER, JWT_AUDIENCE } from '../auth/jwt-constants.js';
import { appLogger } from '../utils/logger.js';
import Redis from 'ioredis';
import {
  parsePasskeyAuth, passkeyAuthAddress, sha256 as passkeySha256, sha3 as passkeySha3, framed as passkeyFramed,
  verifyPasskeyAssertion, type PasskeyAuth,
} from '../services/passkey/webauthn.js';

type QueryResult = { rows: Record<string, unknown>[] };

type DbExecutor = {
  execute: (sql: string, params?: unknown[]) => Promise<QueryResult>;
};

/**
 * Login key schemes. 'evm' is the original secp256k1 personal_sign flow and
 * stays the default so existing clients are unchanged. 'ed25519' is the
 * first-party wallet scheme decided in core4#3234 (SLIP-0010 ed25519, the
 * client signs); its JWT sub is the core4 chain address of the signing key,
 * which is what the wallet routes compare against a signed transfer's from.
 * 'session_key' is a device key the owner registered on chain with limits
 * (core4 feature session_keys); it signs in for the OWNER (JWT sub = owner
 * address) only while core4 lists it as active with the wallet_login method.
 * 'passkey' is a P-256 WebAuthn passkey wallet (core4 accounts/passkey.rs); its JWT sub is the passkey
 * address, derived from the credential's key and RP ID hash. Off unless PASSKEY_LOGIN_ENABLED=true.
 */
export type WalletLoginScheme = 'evm' | 'ed25519' | 'session_key' | 'passkey';

interface WalletLoginRequest {
  address: string;
  signature: string;
  nonce: string;
  scheme?: string;
  pubkey?: string;
  /** scheme 'passkey' only: the WebAuthn assertion (services/passkey/webauthn.ts PasskeyAuth). */
  passkey_auth?: unknown;
}

interface RefreshRequest {
  refreshToken: string;
}

interface AuthTokenResponse {
  jwt: string;
  refreshToken: string;
  expiresIn: number;
}

interface RefreshTokenRecord {
  address: string;
  expiresAtMs: number;
  walletScheme?: WalletLoginScheme;
  sessionPublicKey?: string;
}

export interface WalletLoginChallenge {
  nonce: string;
  message: string;
  issuedAt: string;
  expirationTime: string;
}

interface StoredWalletLoginChallenge extends WalletLoginChallenge {
  origin: string;
  // A string since the mainnet launch ("001"); challenges stored before it hold a number.
  chainId: string | number;
  // Absent on challenges stored before ed25519 login existed: those are EVM.
  scheme?: WalletLoginScheme;
  network?: string;
  sessionPublicKey?: string;
}

interface WalletLoginMessageInput {
  address: string;
  origin: string;
  chainId: string;
  nonce: string;
  issuedAt: string;
  expirationTime: string;
}

interface Ed25519WalletLoginMessageInput extends WalletLoginMessageInput {
  network: string;
}

interface SessionKeyWalletLoginMessageInput extends Ed25519WalletLoginMessageInput {
  sessionPublicKey: string;
}

/** One record of core4 GET /accounts/{owner}/session-keys (fields this service reads). */
export interface SessionKeyListRecord {
  public_key?: unknown;
  status?: unknown;
  allowed_methods?: unknown;
}

export interface SessionKeyList {
  owner?: unknown;
  feature_active?: unknown;
  session_keys?: unknown;
}

/** Reads an owner's session keys from core4 (Reader credential). */
export type SessionKeyLookup = (owner: string) => Promise<SessionKeyList>;

interface CreateWalletAuthServiceOptions {
  db?: DbExecutor;
  jwtSecret?: string;
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
  redis?: Redis;
  nonceTtlSec?: number;
  walletAuthOrigin?: string;
  walletAuthChainId?: number | string;
  walletAuthNetwork?: string;
  now?: () => Date;
  sessionKeyLookup?: SessionKeyLookup;
  /** Passkey login switch. Default: PASSKEY_LOGIN_ENABLED === 'true'. */
  passkeyLoginEnabled?: boolean;
  /** The one RP ID a login passkey may belong to. Default: PASSKEY_LOGIN_RP_ID, else the auth origin's host. */
  passkeyRpId?: string;
  /** Exact clientDataJSON origins accepted. Default: PASSKEY_LOGIN_ALLOWED_ORIGINS, else the auth origin (+ www). */
  passkeyAllowedOrigins?: string[];
}

export class WalletNonceRateLimitError extends Error {
  readonly code = 'WALLET_NONCE_RATE_LIMIT';
  readonly retryAfterSec: number;

  constructor(retryAfterSec: number) {
    super('Too many wallet nonce requests, please try again later.');
    this.name = 'WalletNonceRateLimitError';
    this.retryAfterSec = Math.max(1, retryAfterSec);
  }
}

// Each client gets eight issuances per scheme/address per nonce-TTL window, so
// requests from other clients cannot use up an address's allowance. A larger
// per-address backstop (across all clients) only bounds Redis memory. Refuse
// new requests rather than evict an unexpired challenge: outstanding
// challenges stay redeemable. Because each challenge also expires after one
// window, at most two backstop windows of challenges can overlap. All keys
// share a Redis hash tag.
const NONCE_ISSUANCE_LIMIT = 8;
const NONCE_ISSUANCE_ADDRESS_BACKSTOP = 64;
// KEYS: per-client counter, per-address backstop counter, challenge.
// ARGV: client limit, ttl, challenge value, backstop limit.
const ISSUE_NONCE = `-- wallet_nonce_issuance_v3
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
if used >= tonumber(ARGV[1]) then
  return {0, redis.call('TTL', KEYS[1])}
end
local total = tonumber(redis.call('GET', KEYS[2]) or '0')
if total >= tonumber(ARGV[4]) then
  return {0, redis.call('TTL', KEYS[2])}
end
if redis.call('EXISTS', KEYS[3]) == 1 then return {-1, 0} end
if used == 0 then
  redis.call('SET', KEYS[1], 1, 'EX', ARGV[2])
else
  redis.call('INCR', KEYS[1])
end
if total == 0 then
  redis.call('SET', KEYS[2], 1, 'EX', ARGV[2])
else
  redis.call('INCR', KEYS[2])
end
redis.call('SET', KEYS[3], ARGV[3], 'EX', ARGV[2])
return {1, tonumber(ARGV[2])}`;

function defaultDb(): DbExecutor {
  // Lazy dynamic import — avoids "require is not defined" in ESM bundles (#268)
  let cachedExecuteQuery: ((sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) | null = null;
  return {
    execute: async (sql: string, params?: unknown[]) => {
      if (!cachedExecuteQuery) {
        const mod = await import('../../database/index.js');
        cachedExecuteQuery = mod.executeQuery;
      }
      return cachedExecuteQuery!(sql, params);
    },
  };
}

function isEvmAddress(address: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(address);
}

// Same derivation the signed-transfer contract uses (SHA3-256, not Keccak),
// so the JWT sub an ed25519 login mints is the address core4 authorize_debit
// binds to that key.
const { ed25519PublicKeyToLaunchAddress } = require('./wallet-transfer-contract.js') as {
  ed25519PublicKeyToLaunchAddress: (publicKeyHex: string) => string | null;
};

// Strict point decoding for the verify_strict pre-checks below. Pinned exact:
// ExtendedPoint.fromHex(hex, false) enforces canonical encodings and
// isSmallOrder() detects the 8-torsion.
const { ed25519: nobleEd25519 } = require('@noble/curves/ed25519') as {
  ed25519: {
    ExtendedPoint: {
      fromHex: (hex: string, zip215?: boolean) => { isSmallOrder: () => boolean };
    };
  };
};

// Ed25519 group order L = 2^252 + 27742317777372353535851937790883648493.
const ED25519_L = (1n << 252n) + 27742317777372353535851937790883648493n;

/**
 * True when `hex` is a canonically encoded Ed25519 point that is NOT of small
 * order. core4 verifies with ed25519-dalek verify_strict
 * (shared-protocol/src/crypto/signature.rs), which rejects small-order public
 * keys and R. OpenSSL (node:crypto) does not: with A = identity, R = identity
 * and S = 0, crypto.verify returns true for ANY message. Without this check a
 * JWT could be minted for a keyless address with no private key.
 */
export function isStrictEd25519Point(hex: string): boolean {
  try {
    return !nobleEd25519.ExtendedPoint.fromHex(hex, false).isSmallOrder();
  } catch {
    return false;
  }
}

function isCanonicalEd25519Scalar(littleEndianHex: string): boolean {
  const s = BigInt(`0x${Buffer.from(littleEndianHex, 'hex').reverse().toString('hex')}`);
  return s < ED25519_L;
}

// RFC 8410 SubjectPublicKeyInfo prefix for a raw 32-byte Ed25519 key.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * Versioned domain tag on the first line of the ed25519 challenge. It keeps a
 * login signature from being valid as any other signature the same key makes
 * (e.g. a transparent-transfer authorization, whose preimage starts with
 * wrfcoin_transparent_transfer_auth_v2) and lets the format evolve.
 */
export const ED25519_WALLET_LOGIN_DOMAIN = 'wrfcoin_wallet_login_ed25519_v1';

/**
 * Domain tag of the session-key challenge. Distinct from the ed25519 tag so a
 * device key's login signature can never be replayed as the owner key's, and
 * from wrfcoin_session_key_transfer_auth_v1 so it is never a transfer.
 */
export const SESSION_KEY_WALLET_LOGIN_DOMAIN = 'wrfcoin_wallet_login_session_key_v1';

/** The method a session key's grant must allow to sign in. */
export const SESSION_KEY_LOGIN_METHOD = 'wallet_login';

export function parseWalletLoginScheme(raw: unknown): WalletLoginScheme {
  if (raw === undefined || raw === null || raw === '') return 'evm';
  if (typeof raw !== 'string') throw new Error('unsupported wallet login scheme');
  const scheme = raw.trim().toLowerCase();
  if (scheme === 'evm' || scheme === 'secp256k1') return 'evm';
  if (scheme === 'ed25519') return 'ed25519';
  if (scheme === 'session_key') return 'session_key';
  if (scheme === 'passkey') return 'passkey';
  throw new Error('unsupported wallet login scheme');
}

function stripHexPrefix(value: string): string {
  return value.startsWith('0x') || value.startsWith('0X') ? value.slice(2) : value;
}

function resolveWalletAuthNetwork(explicitNetwork?: string): string {
  const network = (
    explicitNetwork ??
    process.env.WRFCOIN_WALLET_AUTH_NETWORK ??
    process.env.WRFCOIN_NETWORK_ID ??
    process.env.NETWORK_ID ??
    'testnet'
  ).trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(network)) {
    throw new Error('wallet auth network must be 1-64 characters of [A-Za-z0-9._-]');
  }
  return network;
}

function resolveWalletAuthOrigin(explicitOrigin?: string): string {
  const rawOrigin = (
    explicitOrigin ??
    process.env.WRFCOIN_WALLET_AUTH_ORIGIN ??
    process.env.CORS_ORIGIN ??
    ''
  ).trim();

  if (!rawOrigin) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('WRFCOIN_WALLET_AUTH_ORIGIN is required in production');
    }
    return 'http://localhost:5000';
  }
  if (rawOrigin.includes(',')) {
    throw new Error('wallet auth origin must be one exact origin');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new Error('wallet auth origin must be a valid absolute URL');
  }

  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error('wallet auth origin must be an origin without credentials, path, query, or fragment');
  }
  if (process.env.NODE_ENV === 'production' && parsed.protocol !== 'https:') {
    throw new Error('wallet auth origin must use HTTPS in production');
  }

  return parsed.origin;
}

/**
 * The chain id the login challenge names: an opaque string, exactly as core4 uses it ("888" testnet,
 * "001" mainnet). Never parsed as a number: Number("001") is 1, which would put the wrong chain in
 * every mainnet challenge and make every wallet refuse to sign it.
 */
export function resolveWalletAuthChainId(explicitChainId?: number | string): string {
  const rawChainId =
    explicitChainId ??
    process.env.WRFCOIN_WALLET_AUTH_CHAIN_ID ??
    process.env.WRFCOIN_CHAIN_ID ??
    process.env.PAYMASTER_CHAIN_ID ??
    '777';
  const chainId = String(rawChainId).trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(chainId)) {
    throw new Error('wallet auth chain ID must be 1-64 characters of [A-Za-z0-9._-]');
  }
  return chainId;
}

/** The challenge's purpose line, naming the network the backend serves. Testnet's line is unchanged. */
export function walletLoginPurpose(network: string): string {
  return network === 'mainnet' ? 'Sign in to WRFCoin Mainnet.' : 'Sign in to WRFCoin Testnet.';
}

/** `network` names the network in the purpose line; omitted, the line is testnet's (unchanged bytes). */
export function buildWalletLoginMessage(input: WalletLoginMessageInput & { network?: string }): string {
  const { getAddress } = require('ethers');
  const domain = new URL(input.origin).host;
  return `${domain} wants you to sign in with your Ethereum account:\n${getAddress(input.address)}\n\n${walletLoginPurpose(input.network ?? 'testnet')}\n\nURI: ${input.origin}\nVersion: 1\nChain ID: ${input.chainId}\nNonce: ${input.nonce}\nIssued At: ${input.issuedAt}\nExpiration Time: ${input.expirationTime}`;
}

/**
 * Challenge the ed25519 wallet signs. The same fields as the EVM challenge
 * (relying-party origin/host, address, chain ID, nonce, issue and expiry
 * times) plus the key scheme and network, under a versioned domain tag. The
 * address is the lowercase core4 chain address (it carries no EIP-55
 * checksum). The client signs the UTF-8 bytes of this exact server-issued
 * string with plain ed25519 (no prefix, no pre-hash).
 */
export function buildEd25519WalletLoginMessage(input: Ed25519WalletLoginMessageInput): string {
  const domain = new URL(input.origin).host;
  return `${ED25519_WALLET_LOGIN_DOMAIN}\n${domain} wants you to sign in with your WRFCoin ed25519 account:\n${input.address.toLowerCase()}\n\n${walletLoginPurpose(input.network)}\n\nURI: ${input.origin}\nVersion: 1\nScheme: ed25519\nChain ID: ${input.chainId}\nNetwork: ${input.network}\nNonce: ${input.nonce}\nIssued At: ${input.issuedAt}\nExpiration Time: ${input.expirationTime}`;
}

/**
 * Versioned domain tag of the passkey login challenge. Distinct from every other passkey tag (transfer,
 * payout notify, bond payout), so a login assertion never authorizes anything else and the reverse.
 */
export const PASSKEY_WALLET_LOGIN_DOMAIN = 'wrfcoin_wallet_login_passkey_v1';

/**
 * Passkey login message: the tag, then u32le-length-framed UTF-8 fields (the framing every passkey
 * message uses): origin, chain id (decimal), network, address (lowercase 0x hex), nonce, issued-at and
 * expiry (ISO 8601). The WebAuthn challenge is SHA3-256 of these bytes ({@link passkeyWalletLoginChallenge}).
 */
export function buildPasskeyWalletLoginMessage(input: Ed25519WalletLoginMessageInput): Buffer {
  return Buffer.concat([
    Buffer.from(PASSKEY_WALLET_LOGIN_DOMAIN, 'utf8'),
    passkeyFramed(input.origin), passkeyFramed(String(input.chainId)), passkeyFramed(input.network),
    passkeyFramed(input.address.toLowerCase()), passkeyFramed(input.nonce),
    passkeyFramed(input.issuedAt), passkeyFramed(input.expirationTime),
  ]);
}

/** The 32 bytes a passkey signs in for: SHA3-256 of {@link buildPasskeyWalletLoginMessage}. */
export const passkeyWalletLoginChallenge = (input: Ed25519WalletLoginMessageInput): Buffer =>
  passkeySha3(buildPasskeyWalletLoginMessage(input));

/** Lowercase RP ID: a DNS name (or localhost) without scheme, port or path. */
function resolvePasskeyRpId(explicit: string | undefined, authOrigin: string): string {
  const raw = (explicit ?? process.env.PASSKEY_LOGIN_RP_ID ?? new URL(authOrigin).hostname).trim().toLowerCase();
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(raw)) {
    throw new Error('passkey login RP ID must be a bare host name');
  }
  return raw;
}

/** Exact origins whose host is the RP ID or a subdomain of it (the WebAuthn rule, enforced at startup too). */
function resolvePasskeyAllowedOrigins(explicit: string[] | undefined, authOrigin: string, rpId: string): string[] {
  let list = explicit;
  if (!list) {
    const env = (process.env.PASSKEY_LOGIN_ALLOWED_ORIGINS ?? '').trim();
    if (env) {
      list = env.split(',').map((o) => o.trim()).filter(Boolean);
    } else {
      const base = new URL(authOrigin);
      list = [base.origin];
      if (base.protocol === 'https:' && !base.hostname.startsWith('www.')) {
        list.push(`https://www.${base.host}`);
      }
    }
  }
  return list.map((raw) => {
    let parsed: URL;
    try { parsed = new URL(raw); } catch { throw new Error('passkey login origin must be a valid absolute URL'); }
    if (parsed.origin !== raw.replace(/\/$/, '') || !['https:', 'http:'].includes(parsed.protocol)) {
      throw new Error('passkey login origin must be an exact origin');
    }
    if (process.env.NODE_ENV === 'production' && parsed.protocol !== 'https:') {
      throw new Error('passkey login origin must use HTTPS in production');
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== rpId && !host.endsWith(`.${rpId}`)) {
      throw new Error('passkey login origin must be the RP ID or a subdomain of it');
    }
    return parsed.origin;
  });
}

/**
 * Challenge a device session key signs to sign in for its owner. The ed25519
 * challenge's fields (address = the OWNER's address) under its own domain tag,
 * plus the session public key, so the signature is bound to that one key.
 */
export function buildSessionKeyWalletLoginMessage(input: SessionKeyWalletLoginMessageInput): string {
  const domain = new URL(input.origin).host;
  return `${SESSION_KEY_WALLET_LOGIN_DOMAIN}\n${domain} wants you to sign in with your WRFCoin account using a device key:\n${input.address.toLowerCase()}\n\n${walletLoginPurpose(input.network)}\n\nURI: ${input.origin}\nVersion: 1\nScheme: session_key\nChain ID: ${input.chainId}\nNetwork: ${input.network}\nSession Key: ${input.sessionPublicKey.toLowerCase()}\nNonce: ${input.nonce}\nIssued At: ${input.issuedAt}\nExpiration Time: ${input.expirationTime}`;
}

/**
 * True when core4's list for `owner` has `sessionPublicKey` as an ACTIVE key
 * whose grant allows wallet_login. Anything else (feature off, revoked,
 * expired, not yet valid, exhausted, other methods only, other owner) is false.
 */
export function sessionKeyAllowsLogin(list: SessionKeyList, owner: string, sessionPublicKey: string): boolean {
  if (!list || typeof list !== 'object' || list.feature_active !== true) return false;
  if (typeof list.owner === 'string' && list.owner.toLowerCase() !== owner.toLowerCase()) return false;
  if (!Array.isArray(list.session_keys)) return false;
  const key = sessionPublicKey.toLowerCase();
  return (list.session_keys as SessionKeyListRecord[]).some(
    (record) =>
      !!record &&
      typeof record.public_key === 'string' &&
      record.public_key.toLowerCase() === key &&
      record.status === 'active' &&
      Array.isArray(record.allowed_methods) &&
      record.allowed_methods.includes(SESSION_KEY_LOGIN_METHOD),
  );
}

function defaultSessionKeyLookup(): SessionKeyLookup {
  return async (owner: string) => {
    const { core4ReaderHeaders } = require('../utils/core4-reader-credential.js') as {
      core4ReaderHeaders: (headers?: Record<string, unknown>) => Record<string, string>;
    };
    const { fetchCore4Json, extractCore4Data } = await import('../../shared/core4-route-client.js');
    const response = await fetchCore4Json(`/accounts/${encodeURIComponent(owner.toLowerCase())}/session-keys`, {
      headers: core4ReaderHeaders({}),
    });
    if (!response.ok) throw new Error(`core4 session-key list unavailable (${response.status})`);
    return (extractCore4Data(response.payload) ?? {}) as SessionKeyList;
  };
}

function verifyEd25519Signature(publicKeyHex: string, signatureHex: string, message: string): boolean {
  return verifyEd25519SignatureBytes(publicKeyHex, signatureHex, Buffer.from(message, 'utf8'));
}

/**
 * Strict (dalek verify_strict parity) ed25519 verification over raw bytes.
 * Shared with binary-preimage callers such as mobile station registration
 * (backend#1288); the string form above signs UTF-8 text.
 */
export function verifyEd25519SignatureBytes(
  publicKeyHex: string,
  signatureHex: string,
  message: Uint8Array
): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(publicKeyHex) || !/^[0-9a-fA-F]{128}$/.test(signatureHex)) {
    return false;
  }
  // verify_strict parity: reject small-order or non-canonical A and R, and a
  // non-canonical S, before OpenSSL's (non-strict) cofactorless check.
  if (
    !isStrictEd25519Point(publicKeyHex) ||
    !isStrictEd25519Point(signatureHex.slice(0, 64)) ||
    !isCanonicalEd25519Scalar(signatureHex.slice(64))
  ) {
    return false;
  }
  try {
    const key = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, 'hex')]),
      format: 'der',
      type: 'spki',
    });
    return crypto.verify(null, Buffer.from(message), key, Buffer.from(signatureHex, 'hex'));
  } catch (error) {
    appLogger.warn('ed25519 signature verification failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function verifyWalletSignature(
  address: string,
  signature: string,
  message: string
): Promise<boolean> {
  if (!isEvmAddress(address)) {
    throw new Error('unsupported wallet address format for login');
  }

  try {
    const { getAddress, verifyMessage } = require('ethers');
    const recoveredAddress = getAddress(verifyMessage(message, signature));
    return recoveredAddress.toLowerCase() === getAddress(address).toLowerCase();
  } catch (error) {
    appLogger.warn('EVM signature verification failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export function createWalletAuthService(options: CreateWalletAuthServiceOptions = {}) {
  const db = options.db ?? defaultDb();
  const jwtSecret = options.jwtSecret || process.env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error('JWT_SECRET is required');
  }
  if (jwtSecret.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters');
  }
  const accessTokenTtlSec = options.accessTokenTtlSec || 15 * 60;
  const refreshTokenTtlSec = options.refreshTokenTtlSec || 7 * 24 * 60 * 60;
  const nonceTtlSec = options.nonceTtlSec || 300;
  const walletAuthOrigin = resolveWalletAuthOrigin(options.walletAuthOrigin);
  const walletAuthChainId = resolveWalletAuthChainId(options.walletAuthChainId);
  const walletAuthNetwork = resolveWalletAuthNetwork(options.walletAuthNetwork);
  const now = options.now ?? (() => new Date());
  const sessionKeyLookup = options.sessionKeyLookup ?? defaultSessionKeyLookup();
  const passkeyLoginEnabled = options.passkeyLoginEnabled ?? process.env.PASSKEY_LOGIN_ENABLED === 'true';
  const passkeyRpId = passkeyLoginEnabled ? resolvePasskeyRpId(options.passkeyRpId, walletAuthOrigin) : '';
  const passkeyRpIdHash = passkeyLoginEnabled ? passkeySha256(Buffer.from(passkeyRpId, 'utf8')) : Buffer.alloc(0);
  const passkeyAllowedOrigins = passkeyLoginEnabled
    ? resolvePasskeyAllowedOrigins(options.passkeyAllowedOrigins, walletAuthOrigin, passkeyRpId)
    : [];

  function assertPasskeyLoginEnabled(): void {
    if (!passkeyLoginEnabled) throw new Error('passkey login is not enabled');
  }
  let _redis: Redis | null = options.redis ?? null;

  function getRedis(): Redis {
    if (!_redis) {
      _redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
        lazyConnect: true,
        maxRetriesPerRequest: 3,
      });
    }
    return _redis;
  }

  // Read-only compatibility for challenges issued before the v2 storage change.
  // They expire naturally and can still be redeemed once; issuance never writes
  // this shared legacy slot again.
  function legacyNonceKey(scheme: WalletLoginScheme, address: string): string {
    return scheme === 'ed25519'
      ? `wallet:nonce:ed25519:${address.toLowerCase()}`
      : `wallet:nonce:${address.toLowerCase()}`;
  }

  function nonceBucketKey(scheme: WalletLoginScheme, address: string): string {
    return `wallet:nonce:v2:{${scheme}:${address.toLowerCase()}}`;
  }

  function nonceKey(scheme: WalletLoginScheme, address: string, nonce: string): string {
    return `${nonceBucketKey(scheme, address)}:challenge:${encodeURIComponent(nonce)}`;
  }

  function buildChallengeMessage(
    scheme: WalletLoginScheme,
    input: WalletLoginMessageInput,
    sessionPublicKey = '',
  ): string {
    if (scheme === 'session_key') {
      return buildSessionKeyWalletLoginMessage({ ...input, network: walletAuthNetwork, sessionPublicKey });
    }
    if (scheme === 'passkey') {
      // Stored and returned as hex; the passkey signs SHA3-256 of these bytes.
      return buildPasskeyWalletLoginMessage({ ...input, network: walletAuthNetwork }).toString('hex');
    }
    return scheme === 'ed25519'
      ? buildEd25519WalletLoginMessage({ ...input, network: walletAuthNetwork })
      : buildWalletLoginMessage({ ...input, network: walletAuthNetwork });
  }

  function parseSessionPublicKey(raw: unknown): string {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error('session public key is required for session_key login');
    }
    const key = stripHexPrefix(raw.trim()).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(key) || !isStrictEd25519Point(key)) {
      throw new Error('session public key must be a canonical 32-byte ed25519 key in hex');
    }
    return key;
  }

  async function assertSessionKeyCanLogin(owner: string, sessionPublicKey: string): Promise<void> {
    let list: SessionKeyList;
    try {
      list = await sessionKeyLookup(owner);
    } catch (error) {
      appLogger.warn('session key lookup failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error('session key status is unavailable');
    }
    if (!sessionKeyAllowsLogin(list, owner, sessionPublicKey)) {
      throw new Error('session key is not active for wallet login on this account');
    }
  }

  async function generateNonce(
    address: string,
    rawScheme?: unknown,
    rawSessionPublicKey?: unknown,
    clientKey?: string,
  ): Promise<WalletLoginChallenge & {
    scheme?: WalletLoginScheme; network?: string; sessionPublicKey?: string;
    chainId?: string; origin?: string; challenge?: string;
  }> {
    const scheme = parseWalletLoginScheme(rawScheme);
    if (scheme === 'passkey') assertPasskeyLoginEnabled();
    if (!isEvmAddress(address)) {
      throw new Error('invalid address format');
    }
    // Passkey addresses are lowercase hex (core4 passkey_account_address); key the nonce on that form.
    if (scheme === 'passkey') address = address.toLowerCase();
    const sessionPublicKey = scheme === 'session_key' ? parseSessionPublicKey(rawSessionPublicKey) : '';
    const nonce = crypto.randomBytes(32).toString('hex');
    const issuedAtMs = now().getTime();
    const issuedAt = new Date(issuedAtMs).toISOString();
    const expirationTime = new Date(issuedAtMs + nonceTtlSec * 1000).toISOString();
    const message = buildChallengeMessage(scheme, {
      address,
      origin: walletAuthOrigin,
      chainId: walletAuthChainId,
      nonce,
      issuedAt,
      expirationTime,
    }, sessionPublicKey);
    const challenge: StoredWalletLoginChallenge = {
      nonce,
      message,
      issuedAt,
      expirationTime,
      origin: walletAuthOrigin,
      chainId: walletAuthChainId,
      ...(scheme === 'ed25519' || scheme === 'passkey' ? { scheme, network: walletAuthNetwork } : {}),
      ...(scheme === 'session_key' ? { scheme, network: walletAuthNetwork, sessionPublicKey } : {}),
    };
    // The backstop keeps the pre-v3 counter name, so a window in flight at upgrade still counts.
    const backstopKey = `${nonceBucketKey(scheme, address)}:issuance`;
    const clientBucket = encodeURIComponent(clientKey && clientKey.trim() ? clientKey.trim() : 'unknown');
    const result = await getRedis().eval(ISSUE_NONCE, 3,
      `${backstopKey}:client:${clientBucket}`, backstopKey, nonceKey(scheme, address, nonce),
      NONCE_ISSUANCE_LIMIT, nonceTtlSec, JSON.stringify(challenge), NONCE_ISSUANCE_ADDRESS_BACKSTOP);
    if (!Array.isArray(result) || !Number.isInteger(result[0])) {
      throw new Error('wallet nonce store unavailable');
    }
    if (result[0] === 0) {
      throw new WalletNonceRateLimitError(
        typeof result[1] === 'number' && result[1] >= 0 ? result[1] : nonceTtlSec);
    }
    if (result[0] !== 1) throw new Error('nonce issuance collision — request a new nonce');
    if (scheme === 'ed25519') {
      return { nonce, message, issuedAt, expirationTime, scheme, network: walletAuthNetwork };
    }
    if (scheme === 'session_key') {
      return { nonce, message, issuedAt, expirationTime, scheme, network: walletAuthNetwork, sessionPublicKey };
    }
    if (scheme === 'passkey') {
      // The client rebuilds the message from these fields and checks it before prompting for the passkey.
      return {
        nonce, message, issuedAt, expirationTime, scheme, network: walletAuthNetwork,
        chainId: walletAuthChainId, origin: walletAuthOrigin,
        challenge: passkeySha3(Buffer.from(message, 'hex')).toString('base64url'),
      };
    }
    return { nonce, message, issuedAt, expirationTime };
  }

  async function issueTokens(
    address: string,
    secret: string,
    aTtlSec: number,
    rTtlSec: number,
    walletScheme: WalletLoginScheme = 'evm',
    sessionPublicKey = '',
  ): Promise<AuthTokenResponse> {
    const expiresIn = aTtlSec;

    const accessToken = jwt.sign(
      {
        sub: address,
        address,
        role: 'wallet',
        type: 'access',
        // EVM tokens keep their original claim set.
        ...(walletScheme === 'ed25519' ? { wallet_scheme: 'ed25519' } : {}),
        ...(walletScheme === 'session_key' ? { wallet_scheme: 'session_key' } : {}),
        ...(walletScheme === 'passkey' ? { wallet_scheme: 'passkey' } : {}),
      },
      secret,
      {
        algorithm: 'HS256',
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        expiresIn,
        notBefore: 0,
      }
    );

    const refreshToken = crypto.randomBytes(32).toString('hex');
    const redisKey = `wallet:refresh:${refreshToken}`;
    await getRedis().set(
      redisKey,
      JSON.stringify({
        address,
        expiresAtMs: (Math.floor(Date.now() / 1000) + rTtlSec) * 1000,
        ...(walletScheme === 'ed25519' || walletScheme === 'passkey' ? { walletScheme } : {}),
        ...(walletScheme === 'session_key' ? { walletScheme, sessionPublicKey } : {}),
      }),
      'EX',
      rTtlSec
    );

    return {
      jwt: accessToken,
      refreshToken,
      expiresIn,
    };
  }

  async function walletLogin(payload: WalletLoginRequest): Promise<AuthTokenResponse> {
    const scheme = parseWalletLoginScheme(payload.scheme);
    if (scheme === 'passkey') assertPasskeyLoginEnabled();
    if (
      typeof payload.address !== 'string' || !payload.address ||
      typeof payload.nonce !== 'string' || !payload.nonce ||
      (scheme !== 'passkey' && (typeof payload.signature !== 'string' || !payload.signature))
    ) {
      throw new Error(scheme === 'passkey' ? 'address, passkey_auth, and nonce are required' : 'address, signature, and nonce are required');
    }

    let address = payload.address.trim();
    const signature = typeof payload.signature === 'string' ? payload.signature.trim() : '';
    const nonce = payload.nonce.trim();
    if (!nonce || nonce.length > 128) throw new Error('invalid nonce');
    if (!isEvmAddress(address)) {
      throw new Error('unsupported wallet address format for login');
    }

    let ed25519PublicKey = '';
    if (scheme === 'ed25519') {
      if (typeof payload.pubkey !== 'string' || !payload.pubkey.trim()) {
        throw new Error('pubkey is required for ed25519 login');
      }
      ed25519PublicKey = stripHexPrefix(payload.pubkey.trim());
      if (!/^[0-9a-fA-F]{64}$/.test(ed25519PublicKey)) {
        throw new Error('pubkey must be a 32-byte ed25519 public key in hex');
      }
      if (!/^[0-9a-fA-F]{128}$/.test(stripHexPrefix(signature))) {
        throw new Error('signature must be a 64-byte ed25519 signature in hex');
      }
      // Rejected before the challenge is touched: a small-order or
      // non-canonical key proves no possession of anything (see
      // isStrictEd25519Point).
      if (!isStrictEd25519Point(ed25519PublicKey)) {
        throw new Error('pubkey must be a canonical ed25519 point that is not of small order');
      }
      // Bind the claimed address to the key before touching the challenge,
      // so a mismatched attempt never consumes the owner's nonce.
      const derivedAddress = ed25519PublicKeyToLaunchAddress(ed25519PublicKey);
      if (!derivedAddress || derivedAddress !== address.toLowerCase()) {
        throw new Error('address does not match the ed25519 public key');
      }
      address = derivedAddress;
    }
    let sessionPublicKey = '';
    if (scheme === 'session_key') {
      sessionPublicKey = parseSessionPublicKey(payload.pubkey);
      if (!/^[0-9a-fA-F]{128}$/.test(stripHexPrefix(signature))) {
        throw new Error('signature must be a 64-byte ed25519 signature in hex');
      }
      address = address.toLowerCase();
    }
    let passkeyAuth: PasskeyAuth | null = null;
    if (scheme === 'passkey') {
      const parsed = parsePasskeyAuth(payload.passkey_auth);
      if (typeof parsed === 'string') throw new Error(parsed);
      // All bound before the challenge is touched, so a mismatched attempt never consumes the owner's nonce:
      // the credential belongs to the one pinned RP ID, it derives to the claimed address, and the browser
      // says the ceremony ran on an allowed origin, same-origin.
      if (!Buffer.from(parsed.rp_id_hash, 'hex').equals(passkeyRpIdHash)) {
        throw new Error('passkey belongs to a different RP ID');
      }
      const derivedAddress = passkeyAuthAddress(parsed);
      if (derivedAddress !== address.toLowerCase()) {
        throw new Error('address does not match the passkey');
      }
      let clientData: { origin?: unknown; crossOrigin?: unknown } | null = null;
      try { clientData = JSON.parse(Buffer.from(parsed.client_data_json, 'hex').toString('utf8')); } catch { clientData = null; }
      if (!clientData || typeof clientData !== 'object' || typeof clientData.origin !== 'string' ||
        !passkeyAllowedOrigins.includes(clientData.origin) || clientData.crossOrigin === true) {
        throw new Error('passkey assertion came from an origin that is not allowed');
      }
      address = derivedAddress;
      passkeyAuth = parsed;
    }

    // Validate nonce against Redis (single-use)
    let redisKey = nonceKey(scheme, address, nonce);
    let storedRaw = await getRedis().get(redisKey);
    if (!storedRaw) {
      const legacyKey = legacyNonceKey(scheme, address);
      const legacyRaw = await getRedis().get(legacyKey);
      if (legacyRaw) {
        try {
          if (JSON.parse(legacyRaw)?.nonce === nonce) {
            redisKey = legacyKey;
            storedRaw = legacyRaw;
          }
        } catch { /* An invalid legacy record cannot authorize a login. */ }
      }
    }
    if (!storedRaw) {
      throw new Error('nonce expired or not found — request a new nonce');
    }
    let challenge: StoredWalletLoginChallenge;
    try {
      challenge = JSON.parse(storedRaw) as StoredWalletLoginChallenge;
    } catch {
      await getRedis().del(redisKey);
      throw new Error('wallet login challenge is invalid — request a new nonce');
    }
    const issuedAtMs = Date.parse(challenge.issuedAt);
    const expirationTimeMs = Date.parse(challenge.expirationTime);
    const expectedMessage =
      Number.isFinite(issuedAtMs) && Number.isFinite(expirationTimeMs)
        ? buildChallengeMessage(scheme, {
            address,
            origin: walletAuthOrigin,
            chainId: walletAuthChainId,
            nonce: challenge.nonce,
            issuedAt: challenge.issuedAt,
            expirationTime: challenge.expirationTime,
          }, sessionPublicKey)
        : '';
    if (
      typeof challenge.nonce !== 'string' ||
      typeof challenge.message !== 'string' ||
      (challenge.scheme ?? 'evm') !== scheme ||
      (scheme !== 'evm' && challenge.network !== walletAuthNetwork) ||
      (scheme === 'session_key' && challenge.sessionPublicKey !== sessionPublicKey) ||
      challenge.origin !== walletAuthOrigin ||
      String(challenge.chainId) !== walletAuthChainId ||
      !Number.isFinite(issuedAtMs) ||
      !Number.isFinite(expirationTimeMs) ||
      expirationTimeMs <= issuedAtMs ||
      expirationTimeMs - issuedAtMs > nonceTtlSec * 1000 ||
      challenge.message !== expectedMessage
    ) {
      await getRedis().del(redisKey);
      throw new Error('wallet login challenge is invalid — request a new nonce');
    }
    if (challenge.nonce !== nonce) {
      throw new Error('invalid nonce');
    }
    if (expirationTimeMs <= now().getTime()) {
      await getRedis().del(redisKey);
      throw new Error('nonce expired or not found — request a new nonce');
    }
    // Atomic single-use consume. DEL returns the number of keys it removed.
    // Under concurrent replay two requests can both pass every check above
    // (they read the same stored challenge), but only the one whose DEL
    // actually removes the key (returns 1) may proceed; the loser sees 0 and
    // is rejected. This closes the GET/DEL time-of-check/time-of-use window,
    // so a captured signature cannot be redeemed twice. Placed after the
    // nonce-match and expiry checks so a wrong-nonce attempt never consumes a
    // victim's in-flight challenge.
    const consumed = await getRedis().del(redisKey);
    if (consumed !== 1) {
      throw new Error('nonce already used — request a new nonce');
    }

    const isValid =
      scheme === 'passkey'
        ? passkeyAuth !== null && verifyPasskeyAssertion(passkeyAuth, passkeySha3(Buffer.from(challenge.message, 'hex'))) === null
        : scheme === 'ed25519'
        ? verifyEd25519Signature(ed25519PublicKey, stripHexPrefix(signature), challenge.message)
        : scheme === 'session_key'
          ? verifyEd25519Signature(sessionPublicKey, stripHexPrefix(signature), challenge.message)
          : await verifyWalletSignature(address, signature, challenge.message);
    if (!isValid) {
      throw new Error('invalid wallet signature');
    }
    // Only after the signature proves possession of the key: ask core4 whether
    // the owner registered it, it is live, and its grant allows wallet_login.
    if (scheme === 'session_key') {
      await assertSessionKeyCanLogin(address, sessionPublicKey);
    }

    // Best-effort wallet upsert keeps auth available when local DB auth
    // connectivity is temporarily unavailable during launch-path verification.
    try {
      await db.execute(
        `INSERT INTO wallets (address, network, balance, is_active, created_at, last_updated)
         VALUES ($1, 'testnet', '0', true, now(), now())
         ON CONFLICT (address)
         DO UPDATE SET last_updated = now()`,
        [address]
      );
    } catch (error) {
      appLogger.warn('Wallet auth login proceeding without wallet upsert', {
        address,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return await issueTokens(address, jwtSecret, accessTokenTtlSec, refreshTokenTtlSec, scheme, sessionPublicKey);
  }

  async function refresh(payload: RefreshRequest): Promise<AuthTokenResponse> {
    if (!payload.refreshToken) {
      throw new Error('refreshToken is required');
    }

    const redisKey = `wallet:refresh:${payload.refreshToken}`;
    const raw = await getRedis().get(redisKey);
    if (!raw) {
      throw new Error('invalid refresh token');
    }

    const existing: RefreshTokenRecord = JSON.parse(raw);
    if (existing.expiresAtMs <= Date.now()) {
      await getRedis().del(redisKey);
      throw new Error('refresh token expired');
    }

    // Rotate: consume the old token before issuing a new one. Only the caller
    // whose DEL removed the key may mint, so concurrent refreshes of one token
    // yield exactly one new token pair.
    const consumed = await getRedis().del(redisKey);
    if (consumed !== 1) {
      throw new Error('invalid refresh token');
    }

    // Switching passkey login off also stops passkey sessions from refreshing.
    if (existing.walletScheme === 'passkey') assertPasskeyLoginEnabled();

    // A device key that was revoked (or expired) since sign-in stops
    // refreshing: re-check it before minting a new token.
    if (existing.walletScheme === 'session_key') {
      if (typeof existing.sessionPublicKey !== 'string') throw new Error('invalid refresh token');
      await assertSessionKeyCanLogin(existing.address, existing.sessionPublicKey);
    }

    return await issueTokens(
      existing.address,
      jwtSecret,
      accessTokenTtlSec,
      refreshTokenTtlSec,
      existing.walletScheme === 'ed25519' || existing.walletScheme === 'session_key' || existing.walletScheme === 'passkey'
        ? existing.walletScheme
        : 'evm',
      existing.walletScheme === 'session_key' ? existing.sessionPublicKey : '',
    );
  }

  return {
    walletLogin,
    refresh,
    generateNonce,
  };
}
