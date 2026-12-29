import express from 'express';
import request from 'supertest';
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { captureOwnerActionRawBody, createStationOwnerRouter } from '../routes/station-owner-routes';
import { stationAlias } from '../utils/station-alias';

const originalToken = process.env.WRFCOIN_CONTRIBUTOR_TOKEN;
beforeEach(() => {
  process.env.WRFCOIN_CONTRIBUTOR_TOKEN = 'test-only-contributor-token'; // secret-leak-ok: synthetic test stub
});
afterEach(() => {
  if (originalToken === undefined) delete process.env.WRFCOIN_CONTRIBUTOR_TOKEN;
  else process.env.WRFCOIN_CONTRIBUTOR_TOKEN = originalToken;
});

const STATION_ID = 'st-guard-test-1';
const ALIAS = stationAlias(STATION_ID);
const OWNER = `0x${'aa'.repeat(20)}`;
const OTHER = `0x${'bb'.repeat(20)}`;
const PK = 'cc'.repeat(32);
const SIG = 'dd'.repeat(64);
const NOW = 1_767_000_000_000;

function transferPayload() {
  return {
    tx_kind: 'station_owner_transfer_v1',
    station_id: STATION_ID,
    from_owner_address: OWNER,
    from_owner_pubkey: PK,
    to_owner_address: OTHER,
    to_owner_pubkey: PK,
    transfer_nonce: 0,
    expires_at_height: 1000,
    from_owner_signature: SIG,
    to_owner_signature: SIG,
  };
}

function makeApp(nodeCode: string, callerWallet: string = OWNER) {
  const app = express();
  app.use(express.json({ verify: captureOwnerActionRawBody }));
  app.use('/api', createStationOwnerRouter({
    db: { execute: async () => ({ rows: [{ station_id: STATION_ID, alias: ALIAS }] }) },
    now: () => NOW,
    walletOf: () => callerWallet,
    isOperator: () => true,
    chainIdentity: () => ({ chainId: '777', networkId: 'testnet' }),
    fetchCore4Json: async () => ({
      ok: false,
      status: 422,
      payload: { error: { code: nodeCode, message: 'raw upstream text' } },
    }),
  }));
  return app;
}

function recoveryExecutePayload() {
  return {
    tx_kind: 'station_owner_recovery_execute_v1',
    station_id: STATION_ID,
    recovery_nonce: 0,
  };
}

describe('station-owner-routes guard refusals', () => {
  it('names the receiving wallet for SP_STATION_UPGRADED_RECIPIENT when sender or recipient submits a transfer', async () => {
    for (const caller of [OWNER, OTHER]) {
      const res = await request(makeApp('SP_STATION_UPGRADED_RECIPIENT', caller))
        .post(`/api/stations/${ALIAS}/owner-actions`)
        .send({ kind: 'transfer', payload: transferPayload() });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('SP_STATION_UPGRADED_RECIPIENT');
      expect(res.body.error.message).toMatch(/^The receiving wallet has already upgraded to post-quantum signing/i);
      expect(res.body.error.message).not.toMatch(/this wallet has already upgraded/i);
      expect(res.body.error.message).not.toMatch(/rejected the transaction|temporarily unavailable/i);
    }
  });

  it('names the receiving wallet for SP_STATION_UPGRADED_RECIPIENT on recovery execute', async () => {
    const res = await request(makeApp('SP_STATION_UPGRADED_RECIPIENT', OTHER))
      .post(`/api/stations/${ALIAS}/owner-actions`)
      .send({ kind: 'recovery_execute', payload: recoveryExecutePayload() });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('SP_STATION_UPGRADED_RECIPIENT');
    expect(res.body.error.message).toMatch(/^The receiving wallet has already upgraded to post-quantum signing/i);
    expect(res.body.error.message).not.toMatch(/this wallet has already upgraded/i);
  });

  it('maps SP_STATION_OWNER_UPGRADE_REFUSED to a permanent plain-language message', async () => {
    const res = await request(makeApp('SP_STATION_OWNER_UPGRADE_REFUSED'))
      .post(`/api/stations/${ALIAS}/owner-actions`)
      .send({ kind: 'transfer', payload: transferPayload() });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('SP_STATION_OWNER_UPGRADE_REFUSED');
    expect(res.body.error.message).toMatch(/owns a weather station or is named on a pending recovery/i);
    expect(res.body.error.message).not.toMatch(/rejected the transaction|temporarily unavailable/i);
  });
});
