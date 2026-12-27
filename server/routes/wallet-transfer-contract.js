const { createHash } = require('crypto');
const { parseSessionKeyAuth } = require('./session-key-contract');
const { parseSecurityKeyAssertion } = require('./chain-protections-contract');
const { parseTaggedKeySpendProof } = require('./tagged-key-contract');

const U64_MAX = 18446744073709551615n;
const TRANSPARENT_TRANSFER_AUTH_DOMAIN = Buffer.from('wrfcoin_transparent_transfer_auth_v2');

const SIGNED_TRANSFER_CONTRACT = Object.freeze({
  fields: ['from', 'to', 'amount', 'nonce', 'auth_pubkey', 'auth_signature'],
  amount: Object.freeze({
    requestUnit: 'integer base units',
    core4Unit: 'integer base units',
    signedAs: 'u64 little-endian',
  }),
  keyScheme: 'ed25519',
  authorizationPreimage:
    'core4 TransparentTransferPayload::authorization_message(nonce); shared-protocol transaction.rs',
});

function isLaunchAddress(value) {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
}

/**
 * core4 chain address of an ed25519 public key:
 * 0x + hex(SHA3-256(pubkey)[..20]). SHA3-256 (FIPS 202), NOT Keccak-256.
 * Pinned by contract-fixtures/wallet-key-scheme-vector.json (core4#3234) and
 * matching shared-protocol Address::from_public_key, which authorize_debit
 * compares against a signed transfer's from.
 * Returns the lowercase address, or null when the key is not 32 bytes of hex.
 */
function ed25519PublicKeyToLaunchAddress(publicKeyHex) {
  if (typeof publicKeyHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(publicKeyHex)) {
    return null;
  }
  const digest = createHash('sha3-256').update(Buffer.from(publicKeyHex, 'hex')).digest('hex');
  return `0x${digest.slice(0, 40)}`;
}

function parseBaseUnits(value) {
  let raw;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    raw = String(value);
  } else if (typeof value === 'string') {
    raw = value.trim();
  } else {
    return null;
  }
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const units = BigInt(raw);
  return units <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(units) : null;
}

function parseNonce(value) {
  let raw;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    raw = String(value);
  } else if (typeof value === 'string') {
    raw = value;
  } else {
    return null;
  }
  if (!/^\d{1,20}$/.test(raw) || BigInt(raw) > U64_MAX) return null;
  return raw;
}

function u32le(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value);
  return out;
}

function u64le(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
}

function framed(value) {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([u32le(bytes.length), bytes]);
}

function transparentTransferMessage({ chainId, networkId, from, to, amount, nonce }) {
  return Buffer.concat([
    TRANSPARENT_TRANSFER_AUTH_DOMAIN,
    framed(chainId),
    framed(networkId),
    framed(from),
    framed(to),
    u64le(amount),
    u64le(nonce),
  ]);
}

function parseTransferFields(body) {
  if (!isLaunchAddress(body.from) || !isLaunchAddress(body.to)) {
    return { ok: false, code: 'VALIDATION_ERROR', message: 'from and to must be core4 hex addresses' };
  }
  const amount = parseBaseUnits(body.amount);
  if (amount === null) {
    return { ok: false, code: 'VALIDATION_ERROR', message: 'amount must be a positive integer number of base units and fit a JSON integer' };
  }
  const nonce = parseNonce(body.nonce);
  if (nonce === null) {
    return { ok: false, code: 'VALIDATION_ERROR', message: 'nonce must be a decimal u64 string' };
  }
  return { ok: true, amount, nonce };
}

function parseSessionKeySignedTransfer(body, rawSessionKeyAuth) {
  if (body.nonce === undefined) {
    return { ok: false, code: 'VALIDATION_ERROR', message: 'nonce must be a decimal u64 string' };
  }
  const common = parseTransferFields(body);
  if (!common.ok) return common;
  const sessionKeyAuth = parseSessionKeyAuth(rawSessionKeyAuth);
  if (!sessionKeyAuth.ok) return { ok: false, code: 'VALIDATION_ERROR', message: sessionKeyAuth.message };
  return {
    ok: true,
    value: { from: body.from, to: body.to, amount: common.amount, nonce: common.nonce, sessionKeyAuth: sessionKeyAuth.value },
  };
}

function parseTaggedKeySignedTransfer(body, rawTaggedKeyAuth) {
  if (body.nonce === undefined) {
    return { ok: false, code: 'VALIDATION_ERROR', message: 'nonce must be a decimal u64 string' };
  }
  const common = parseTransferFields(body);
  if (!common.ok) return common;
  const taggedKeyAuth = parseTaggedKeySpendProof(rawTaggedKeyAuth);
  if (!taggedKeyAuth.ok) return { ok: false, code: 'VALIDATION_ERROR', message: taggedKeyAuth.message };
  return {
    ok: true,
    value: { from: body.from, to: body.to, amount: common.amount, nonce: common.nonce, taggedKeyAuth: taggedKeyAuth.value },
  };
}

/**
 * A signed transfer is authorized by EITHER:
 * - the owner's ed25519 key (`auth_pubkey`/`auth_signature`, plus optional `security_key_auth`),
 * - a registered session key (`session_key_auth`), OR
 * - a hybrid post-quantum key (`tagged_key_auth`, Stage 2D `pq_hybrid_sig_v1`).
 * Never combine mutually exclusive authorization modes.
 */
function parseSignedTransfer(body = {}) {
  const from = body.from;
  const to = body.to;
  const authPubkey = body.authPubkey ?? body.auth_pubkey;
  const authSignature = body.authSignature ?? body.auth_signature;
  const rawSessionKeyAuth = body.sessionKeyAuth ?? body.session_key_auth;
  const rawTaggedKeyAuth = body.taggedKeyAuth ?? body.tagged_key_auth;
  // security_key_spend: an optional WebAuthn assertion that goes WITH the owner's
  // ed25519 signature (core4 ignores it for an account without the rule).
  const rawSecurityKeyAuth = body.security_key_auth;
  if (rawTaggedKeyAuth !== undefined && rawTaggedKeyAuth !== null) {
    if (authPubkey || authSignature) {
      return { ok: false, code: 'VALIDATION_ERROR', message: 'send either auth_pubkey/auth_signature or tagged_key_auth, not both' };
    }
    if (rawSessionKeyAuth !== undefined && rawSessionKeyAuth !== null) {
      return { ok: false, code: 'VALIDATION_ERROR', message: 'send either session_key_auth or tagged_key_auth, not both' };
    }
    if (rawSecurityKeyAuth !== undefined && rawSecurityKeyAuth !== null) {
      return { ok: false, code: 'VALIDATION_ERROR', message: 'security_key_auth goes with auth_pubkey/auth_signature, not tagged_key_auth' };
    }
    return parseTaggedKeySignedTransfer(body, rawTaggedKeyAuth);
  }
  if (rawSessionKeyAuth !== undefined && rawSessionKeyAuth !== null) {
    if (rawSecurityKeyAuth !== undefined && rawSecurityKeyAuth !== null) {
      return { ok: false, code: 'VALIDATION_ERROR', message: 'security_key_auth goes with auth_pubkey/auth_signature, not session_key_auth' };
    }
    if (authPubkey || authSignature) {
      return { ok: false, code: 'VALIDATION_ERROR', message: 'send either auth_pubkey/auth_signature or session_key_auth, not both' };
    }
    return parseSessionKeySignedTransfer(body, rawSessionKeyAuth);
  }
  const missingSignature = !authPubkey || !authSignature || body.nonce === undefined;
  if (missingSignature) {
    return { ok: false, unsigned: true, code: 'SIGNED_TRANSFER_REQUIRED', message: 'unsigned transfers cannot settle; submit a client-signed transparent transfer (see SIGNED_TRANSFER_CONTRACT)' };
  }
  const common = parseTransferFields(body);
  if (!common.ok) return common;
  const { amount, nonce } = common;
  if (typeof authPubkey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(authPubkey)) {
    return { ok: false, code: 'VALIDATION_ERROR', message: 'auth_pubkey must be a 32-byte ed25519 public key in hex' };
  }
  if (typeof authSignature !== 'string' || !/^[0-9a-fA-F]{128}$/.test(authSignature)) {
    return { ok: false, code: 'VALIDATION_ERROR', message: 'auth_signature must be a 64-byte ed25519 signature in hex' };
  }
  let securityKeyAuth = null;
  if (rawSecurityKeyAuth !== undefined && rawSecurityKeyAuth !== null) {
    const parsed = parseSecurityKeyAssertion(rawSecurityKeyAuth);
    if (!parsed.ok) return { ok: false, code: 'VALIDATION_ERROR', message: parsed.message };
    securityKeyAuth = parsed.value;
  }
  return {
    ok: true,
    value: { from, to, amount, nonce, authPubkey, authSignature, ...(securityKeyAuth ? { securityKeyAuth } : {}) },
  };
}

module.exports = {
  SIGNED_TRANSFER_CONTRACT,
  ed25519PublicKeyToLaunchAddress,
  isLaunchAddress,
  parseBaseUnits,
  parseNonce,
  parseSignedTransfer,
  transparentTransferMessage,
};
