/**
 * Post-quantum hybrid account relay tests (`pq_hybrid_sig_v1`, Stage 2D):
 * 1. `parseTaggedKeySpendProof` / `parseTaggedKeyUpgradePayload` / `parseSignedTransfer`
 *    validate exact `0x10` (ML-DSA-65) and `0x11` (ML-DSA-87) shapes and refuse
 *    bad suite tags, wrong byte lengths, mismatched keys, and mixed auth modes.
 * 2. `GET /api/wallet/:address/tagged-key`, `POST /api/wallet/tagged-key/upgrade`,
 *    and `POST /api/wallet/send` (with `tagged_key_auth`) enforce JWT auth +
 *    own-wallet binding and forward payloads unchanged to `core4`.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { JWT_AUDIENCE, JWT_ISSUER } from '../server/auth/jwt-constants';

const taggedContract = require('../server/routes/tagged-key-contract');
const { parseSignedTransfer } = require('../server/routes/wallet-transfer-contract');

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const addressOf = (publicKeyHex: string) =>
  `0x${crypto.createHash('sha3-256').update(Buffer.from(publicKeyHex, 'hex')).digest('hex').slice(0, 40)}`;

function randomEdKey() {
  const key = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, crypto.randomBytes(32)]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }) as Buffer;
  const publicKey = spki.subarray(spki.length - 32).toString('hex');
  return {
    publicKey,
    address: addressOf(publicKey),
    sign: (m: Buffer) => crypto.sign(null, m, key).toString('hex'),
  };
}

const fakeTaggedPubkey = (suiteHex: '10' | '11') =>
  suiteHex + (suiteHex === '10' ? 'aa'.repeat(32 + 1952) : 'bb'.repeat(32 + 2592));
const fakeTaggedSig = (suiteHex: '10' | '11') =>
  suiteHex + (suiteHex === '10' ? 'cc'.repeat(64 + 3309) : 'dd'.repeat(64 + 4627));

interface Seen {
  method: string;
  path: string;
  auth: string | undefined;
  body: any;
}

function startFakeCore4(state: { featureActive: boolean; upgraded: boolean }) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = null;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      seen.push({ method: req.method || '', path: req.url || '', auth: req.headers.authorization, body });

      if (req.method === 'GET' && /^\/accounts\/0x[0-9a-f]{40}\/tagged-key$/.test(req.url || '')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            data: {
              address: (req.url || '').split('/')[2],
              next_height: 52100,
              feature_active_at_next_height: state.featureActive,
              next_nonce: state.upgraded ? 1 : 0,
              generation: state.upgraded ? 1 : 0,
              upgraded: state.upgraded,
              suite_tag: state.upgraded ? 16 : null,
              suite_name: state.upgraded ? 'HybridEd25519MlDsa65' : null,
              key_id: state.upgraded ? '11'.repeat(32) : null,
              classical_disabled: state.upgraded,
            },
          }),
        );
        return;
      }

      if (req.method === 'POST' && req.url === '/accounts/tagged-key/upgrade') {
        if (!state.featureActive) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: { code: 'FEATURE_NOT_ACTIVE', message: 'inactive' } }));
          return;
        }
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            data: {
              accepted: true,
              tx_id: 'pq-upgrade-tx-1',
              tx_type: 'TaggedKeyUpgrade',
              account: body.account,
              nonce: body.nonce,
              suite_tag: 16,
              suite_name: 'HybridEd25519MlDsa65',
            },
          }),
        );
        return;
      }

      if (req.method === 'POST' && req.url === '/transactions/submit') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { tx_id: 'pq-transfer-tx-1' } }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: { code: 'NOT_FOUND', message: 'not found' } }));
    });
  });

  return new Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        seen,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

describe('tagged-key contract validation (Stage 2D)', () => {
  const owner = randomEdKey();
  const other = randomEdKey();
  const to = '0x2222222222222222222222222222222222222222';

  it('accepts valid 0x10 and 0x11 tagged_key_auth spend proofs and rejects invalid ones', () => {
    for (const suite of ['10', '11'] as const) {
      const res = parseSignedTransfer({
        from: owner.address,
        to,
        amount: '100000000',
        nonce: '0',
        tagged_key_auth: {
          public_key: fakeTaggedPubkey(suite),
          signature: fakeTaggedSig(suite),
        },
      });
      expect(res.ok).toBe(true);
      expect(res.value.taggedKeyAuth.public_key).toBe(fakeTaggedPubkey(suite));
    }

    // Mismatched suite tags between pubkey and signature.
    expect(
      parseSignedTransfer({
        from: owner.address,
        to,
        amount: '100000000',
        nonce: '0',
        tagged_key_auth: {
          public_key: fakeTaggedPubkey('10'),
          signature: fakeTaggedSig('11'),
        },
      }).ok,
    ).toBe(false);

    // Combining classical + tagged auth must be rejected.
    expect(
      parseSignedTransfer({
        from: owner.address,
        to,
        amount: '100000000',
        nonce: '0',
        auth_pubkey: owner.publicKey,
        auth_signature: 'ab'.repeat(64),
        tagged_key_auth: {
          public_key: fakeTaggedPubkey('10'),
          signature: fakeTaggedSig('10'),
        },
      }).ok,
    ).toBe(false);
  });

  it('validates classical->hybrid and hybrid->hybrid upgrade payloads', () => {
    const classicalUpgrade = {
      account: owner.address,
      nonce: 0,
      new_public_key: fakeTaggedPubkey('10'),
      current_auth_public_key: owner.publicKey,
      current_auth_signature: 'ef'.repeat(64),
      new_key_pop_signature: fakeTaggedSig('10'),
    };
    const ok1 = taggedContract.parseTaggedKeyUpgradePayload(classicalUpgrade);
    expect(ok1.ok).toBe(true);
    expect(ok1.suiteTag).toBe(0x10);

    // Wrong current Ed25519 key for account.
    expect(
      taggedContract.parseTaggedKeyUpgradePayload({
        ...classicalUpgrade,
        current_auth_public_key: other.publicKey,
      }).ok,
    ).toBe(false);

    // Hybrid -> hybrid rotation (0x10 -> 0x11).
    const rotation = {
      account: owner.address,
      nonce: 1,
      new_public_key: fakeTaggedPubkey('11'),
      current_auth_public_key: fakeTaggedPubkey('10'),
      current_auth_signature: fakeTaggedSig('10'),
      new_key_pop_signature: fakeTaggedSig('11'),
    };
    const ok2 = taggedContract.parseTaggedKeyUpgradePayload(rotation);
    expect(ok2.ok).toBe(true);
    expect(ok2.suiteTag).toBe(0x11);
  });
});

describe('tagged-key HTTP relay routes (fake core4)', () => {
  const JWT_SECRET = 'pq-tagged-key-test-jwt-secret-0123456789abcdef';
  const envKeys = ['CORE4_API_URL', 'JWT_SECRET', 'WRFCOIN_CONTRIBUTOR_TOKEN'];
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const state = { featureActive: true, upgraded: false };
  const owner = randomEdKey();
  const other = randomEdKey();
  const to = '0x2222222222222222222222222222222222222222';
  let core4: Awaited<ReturnType<typeof startFakeCore4>>;
  let app: express.Express;

  const bearer = (address: string) => ({
    Authorization: `Bearer ${jwt.sign(
      { sub: address, address, role: 'wallet', type: 'access' },
      JWT_SECRET,
      { algorithm: 'HS256', issuer: JWT_ISSUER, audience: JWT_AUDIENCE, expiresIn: 600 },
    )}`,
  });

  beforeAll(async () => {
    core4 = await startFakeCore4(state);
    Object.assign(process.env, {
      CORE4_API_URL: core4.url,
      JWT_SECRET,
      WRFCOIN_CONTRIBUTOR_TOKEN: 'test-contributor-token-pq',
    });
    const walletRoutes = require('../server/routes/wallet-routes');
    app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/wallet', walletRoutes.default ?? walletRoutes);
  });

  beforeEach(() => {
    state.featureActive = true;
    state.upgraded = false;
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await core4?.close();
  });

  it('GET /:address/tagged-key enforces auth + own-wallet and proxies core4 status', async () => {
    expect((await request(app).get(`/api/wallet/${owner.address}/tagged-key`)).status).toBe(401);
    expect(
      (await request(app).get(`/api/wallet/${other.address}/tagged-key`).set(bearer(owner.address))).status,
    ).toBe(403);

    state.upgraded = true;
    const res = await request(app)
      .get(`/api/wallet/${owner.address}/tagged-key`)
      .set(bearer(owner.address));
    expect(res.status).toBe(200);
    expect(res.body.data.upgraded).toBe(true);
    expect(res.body.data.suite_tag).toBe(16);
    expect(res.body.data.classical_disabled).toBe(true);
  });

  it('POST /tagged-key/upgrade validates, checks own-wallet, and proxies to core4', async () => {
    const payload = {
      account: owner.address,
      nonce: 0,
      new_public_key: fakeTaggedPubkey('10'),
      current_auth_public_key: owner.publicKey,
      current_auth_signature: 'ef'.repeat(64),
      new_key_pop_signature: fakeTaggedSig('10'),
    };
    expect((await request(app).post('/api/wallet/tagged-key/upgrade').send(payload)).status).toBe(401);
    expect(
      (await request(app).post('/api/wallet/tagged-key/upgrade').set(bearer(other.address)).send(payload)).status,
    ).toBe(403);

    const ok = await request(app)
      .post('/api/wallet/tagged-key/upgrade')
      .set(bearer(owner.address))
      .send(payload);
    expect(ok.status).toBe(202);
    expect(ok.body.hash).toBe('pq-upgrade-tx-1');
    expect(ok.body.suite_tag).toBe(16);

    // Feature-inactive 503 passes through cleanly.
    state.featureActive = false;
    const inactive = await request(app)
      .post('/api/wallet/tagged-key/upgrade')
      .set(bearer(owner.address))
      .send(payload);
    expect(inactive.status).toBe(503);
  });

  it('POST /send forwards tagged_key_auth unchanged to core4 /transactions/submit', async () => {
    const taggedProof = {
      public_key: fakeTaggedPubkey('10'),
      signature: fakeTaggedSig('10'),
    };
    const res = await request(app)
      .post('/api/wallet/send')
      .set(bearer(owner.address))
      .send({
        from: owner.address,
        to,
        amount: '50000000',
        nonce: '7',
        tagged_key_auth: taggedProof,
      });
    expect(res.status).toBe(202);
    expect(res.body.hash).toBe('pq-transfer-tx-1');
    const submitted = core4.seen.filter((s) => s.path === '/transactions/submit').pop()!;
    expect(submitted.body.tagged_key_auth).toEqual(taggedProof);
    expect(submitted.body.auth_pubkey).toBeUndefined();
    expect(submitted.body.auth_signature).toBeUndefined();
  });
});
