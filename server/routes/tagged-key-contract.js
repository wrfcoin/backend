/**
 * Post-quantum hybrid account upgrade and spend contracts (`pq_hybrid_sig_v1`,
 * Stage 2D), mirroring `wrfcoin/core4`:
 * - `shared-protocol/src/accounts/tagged_key.rs` (`TaggedKeySpendProofWire`,
 *   `TaggedKeyUpgradePayload`)
 * - `native-chain/src/bin/launch_api/routes/tagged_key.rs`
 *   (`GET /accounts/{address}/tagged-key`, `POST /accounts/tagged-key/upgrade`)
 *
 * Signatures are verified by `core4` (consensus authority). Here we strictly
 * validate wire shapes, suite tags (`0x10` HybridEd25519MlDsa65 and `0x11`
 * HybridEd25519MlDsa87), exact byte lengths, and classical key -> account
 * derivation so malformed bodies never cost the node ML-DSA verification work.
 */
const { createHash } = require('crypto');

const MAX_TAGGED_KEY_UPGRADE_BODY_BYTES = 32 * 1024; // matches core4 route limit

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ED25519_PUBKEY_BYTES = 32;
const ED25519_SIG_BYTES = 64;

const SUPPORTED_HYBRID_SUITES = Object.freeze({
  0x10: Object.freeze({
    name: 'HybridEd25519MlDsa65',
    pubkeyBytes: 1 + 32 + 1952, // 1985
    sigBytes: 1 + 64 + 3309,    // 3374
  }),
  0x11: Object.freeze({
    name: 'HybridEd25519MlDsa87',
    pubkeyBytes: 1 + 32 + 2592, // 2625
    sigBytes: 1 + 64 + 4627,    // 4692
  }),
});

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isHexOf = (value, bytes) =>
  typeof value === 'string' && value.length === bytes * 2 && /^[0-9a-fA-F]*$/.test(value);
const isU64SafeInt = (value) => Number.isSafeInteger(value) && value >= 0;
const fail = (message) => ({ ok: false, message });

function ed25519PublicKeyToAddress(publicKeyHex) {
  if (!isHexOf(publicKeyHex, ED25519_PUBKEY_BYTES)) return null;
  const digest = createHash('sha3-256').update(Buffer.from(publicKeyHex, 'hex')).digest('hex');
  return `0x${digest.slice(0, 40)}`;
}

function parseTaggedPublicKeyHex(raw, fieldName) {
  if (typeof raw !== 'string') return fail(`${fieldName} must be a hex string`);
  const hex = raw.trim();
  if (hex.length < 4 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return fail(`${fieldName} must be valid canonical tagged hex`);
  }
  const suiteTag = parseInt(hex.slice(0, 2), 16);
  const spec = SUPPORTED_HYBRID_SUITES[suiteTag];
  if (!spec) {
    return fail(`${fieldName} must use a supported hybrid PQ suite (0x10 or 0x11)`);
  }
  if (hex.length !== spec.pubkeyBytes * 2) {
    return fail(`${fieldName} must be ${spec.pubkeyBytes} bytes (${spec.name})`);
  }
  return { ok: true, suiteTag, spec, hex };
}

function parseTaggedSignatureHex(raw, expectedSuiteTag, fieldName) {
  if (typeof raw !== 'string') return fail(`${fieldName} must be a hex string`);
  const hex = raw.trim();
  const spec = SUPPORTED_HYBRID_SUITES[expectedSuiteTag];
  if (!spec) return fail(`unsupported hybrid PQ suite 0x${expectedSuiteTag.toString(16)}`);
  if (hex.length !== spec.sigBytes * 2 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return fail(`${fieldName} must be ${spec.sigBytes} bytes (${spec.name})`);
  }
  const sigSuiteTag = parseInt(hex.slice(0, 2), 16);
  if (sigSuiteTag !== expectedSuiteTag) {
    return fail(`${fieldName} suite tag must match public key suite (${spec.name})`);
  }
  return { ok: true, hex };
}

/**
 * Validate `tagged_key_auth: { public_key, signature }` (`TaggedKeySpendProofWire`).
 */
function parseTaggedKeySpendProof(raw) {
  if (!isPlainObject(raw)) {
    return fail('tagged_key_auth must be an object with public_key and signature');
  }
  const pk = parseTaggedPublicKeyHex(raw.public_key, 'tagged_key_auth.public_key');
  if (!pk.ok) return pk;
  const sig = parseTaggedSignatureHex(raw.signature, pk.suiteTag, 'tagged_key_auth.signature');
  if (!sig.ok) return sig;
  return {
    ok: true,
    suiteTag: pk.suiteTag,
    value: {
      public_key: pk.hex,
      signature: sig.hex,
    },
  };
}

/**
 * Validate `TaggedKeyUpgradePayload` for `POST /accounts/tagged-key/upgrade`.
 */
function parseTaggedKeyUpgradePayload(body) {
  if (!isPlainObject(body)) return fail('tagged-key upgrade body must be an object');
  if (typeof body.account !== 'string' || !ADDRESS.test(body.account.trim())) {
    return fail('account must be a core4 hex address');
  }
  const account = body.account.trim();
  const accountLower = account.toLowerCase();
  if (!isU64SafeInt(body.nonce)) {
    return fail('nonce must be a non-negative integer');
  }

  const newPk = parseTaggedPublicKeyHex(body.new_public_key, 'new_public_key');
  if (!newPk.ok) return newPk;
  const newPop = parseTaggedSignatureHex(
    body.new_key_pop_signature,
    newPk.suiteTag,
    'new_key_pop_signature',
  );
  if (!newPop.ok) return newPop;

  if (typeof body.current_auth_public_key !== 'string') {
    return fail('current_auth_public_key must be a hex string');
  }
  const curPkTrim = body.current_auth_public_key.trim();
  let currentAuthPublicKey;
  let currentAuthSignature;

  if (curPkTrim.length === ED25519_PUBKEY_BYTES * 2) {
    // Initial classical Ed25519 -> hybrid PQ upgrade.
    const derived = ed25519PublicKeyToAddress(curPkTrim);
    if (!derived) return fail('current_auth_public_key must be a 32-byte ed25519 public key in hex');
    if (derived !== accountLower) {
      return fail('current_auth_public_key does not derive to account');
    }
    if (typeof body.current_auth_signature !== 'string' || !isHexOf(body.current_auth_signature.trim(), ED25519_SIG_BYTES)) {
      return fail('current_auth_signature must be a 64-byte ed25519 signature in hex');
    }
    currentAuthPublicKey = curPkTrim;
    currentAuthSignature = body.current_auth_signature.trim();
  } else {
    // Hybrid PQ -> hybrid PQ key rotation.
    const curPk = parseTaggedPublicKeyHex(curPkTrim, 'current_auth_public_key');
    if (!curPk.ok) return curPk;
    const curSig = parseTaggedSignatureHex(
      body.current_auth_signature,
      curPk.suiteTag,
      'current_auth_signature',
    );
    if (!curSig.ok) return curSig;
    currentAuthPublicKey = curPk.hex;
    currentAuthSignature = curSig.hex;
  }

  return {
    ok: true,
    account: accountLower,
    suiteTag: newPk.suiteTag,
    value: {
      account,
      nonce: body.nonce,
      new_public_key: newPk.hex,
      current_auth_public_key: currentAuthPublicKey,
      current_auth_signature: currentAuthSignature,
      new_key_pop_signature: newPop.hex,
    },
  };
}

function taggedKeyBodyTooLarge(body) {
  try {
    return Buffer.byteLength(JSON.stringify(body ?? null), 'utf8') > MAX_TAGGED_KEY_UPGRADE_BODY_BYTES;
  } catch {
    return true;
  }
}

module.exports = {
  MAX_TAGGED_KEY_UPGRADE_BODY_BYTES,
  SUPPORTED_HYBRID_SUITES,
  parseTaggedKeySpendProof,
  parseTaggedKeyUpgradePayload,
  taggedKeyBodyTooLarge,
};
