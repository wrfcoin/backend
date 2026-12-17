/**
 * Text people read names the network this server is configured for. Testnet wording is pinned as exact
 * strings; a configuration that is not one known public pair names no network.
 */
import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { configuredPublicNetwork } from '../server/utils/public-network.js';
import { payoutMessage } from '../server/services/payout-notify/watcher.js';
import { MESSAGES as WEBSITE_STATION_MESSAGES } from '../server/services/website-station-auto-registration.js';
import bondAdmission from '../server/routes/bond-admission-routes.js';
import { createStationRegistrarRouter } from '../server/routes/station-registrar-routes.js';

const KEYS = ['WRFCOIN_CHAIN_ID', 'WRFCOIN_NETWORK_ID', 'BOND_ADMISSION_PROXY_ENABLED', 'BOND_ADMISSION_URL', 'STATION_REGISTRAR_PROXY_ENABLED', 'STATION_REGISTRAR_URL'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const realFetch = global.fetch;
const configure = (chainId?: string, networkId?: string) => {
  for (const [k, v] of [['WRFCOIN_CHAIN_ID', chainId], ['WRFCOIN_NETWORK_ID', networkId]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};
const UNKNOWN: Array<[string | undefined, string | undefined]> = [
  [undefined, undefined], ['888', undefined], [undefined, 'testnet'], ['', ''],
  ['888', 'mainnet'], ['111', 'testnet'], ['0111', 'mainnet'], ['111.0', 'mainnet'], ['777', 'testnet'], ['111', 'Mainnet'],
];

beforeEach(() => configure());
afterAll(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  global.fetch = realFetch;
});

it('only the two exact public pairs have a name', () => {
  expect(configuredPublicNetwork({ WRFCOIN_CHAIN_ID: ' 888 ', WRFCOIN_NETWORK_ID: 'testnet' })).toBe('testnet');
  expect(configuredPublicNetwork({ WRFCOIN_CHAIN_ID: '111', WRFCOIN_NETWORK_ID: 'mainnet' })).toBe('mainnet');
  for (const [chain, network] of UNKNOWN) {
    expect(configuredPublicNetwork({ WRFCOIN_CHAIN_ID: chain, WRFCOIN_NETWORK_ID: network })).toBeNull();
  }
});

describe('payout notification', () => {
  const address = '0x' + 'ab'.repeat(20);
  const body = () => payoutMessage(address, '100000000', '350000000', 10234, [{ role: 'producer', amount: '50000000', height: '10200' }]).body;
  const rest = ' (seen at block 10,234). producer reward 0.5 WRF (block 10,200); plus 2 WRF of node, station or forecast pay. Earned in total: 3.5 WRF.';

  it('keeps the testnet wording exactly', () => {
    configure('888', 'testnet');
    expect(body()).toBe(`0xabab…abab was paid 2.5 WRF on the testnet${rest}`);
  });
  it('says Mainnet on mainnet', () => {
    configure('111', 'mainnet');
    expect(body()).toBe(`0xabab…abab was paid 2.5 WRF on Mainnet${rest}`);
  });
  it.each(UNKNOWN)('names no network for %p / %p', (chain, network) => {
    configure(chain, network);
    expect(body()).toBe(`0xabab…abab was paid 2.5 WRF${rest}`);
  });
});

describe('ceiling refusals', () => {
  const refuseWith = (code: string) => {
    global.fetch = jest.fn(async () => new globalThis.Response(JSON.stringify({ error: { code } }), { status: 429 })) as unknown as typeof fetch;
  };
  const bond = async () => {
    process.env.BOND_ADMISSION_PROXY_ENABLED = 'true';
    process.env.BOND_ADMISSION_URL = 'http://bond-admission.invalid:1';
    refuseWith('ADMISSION_CEILING');
    const res = await request(express().use('/b', bondAdmission)).post('/b')
      .send({ transaction: { synthetic: true }, peerId: 'p', multiaddr: 'm', peerSignature: 's' });
    return res.body.error;
  };
  const phone = async () => {
    process.env.STATION_REGISTRAR_PROXY_ENABLED = 'true';
    process.env.STATION_REGISTRAR_URL = 'http://station-registrar.invalid:1';
    refuseWith('REGISTRAR_CEILING');
    const router = createStationRegistrarRouter({ walletOf: () => null, findAppRegistration: async () => null });
    const res = await request(express().use('/s', router)).get(`/s/requests/mob-${'0a'.repeat(16)}`);
    return res.body.error;
  };

  it.each([
    ['888', 'testnet', 'testnet '],
    ['111', 'mainnet', 'Mainnet '],
    ['777', 'testnet', ''],
  ])('chain %s / %s', async (chain, network, name) => {
    configure(chain, network);
    expect(await bond()).toEqual({ code: 'ADMISSION_CEILING', message: `The ${name}bond ceiling is reached for now` });
    expect(await phone()).toEqual({ code: 'REGISTRAR_CEILING', message: `The ${name}phone station ceiling is reached for now` });
    expect(WEBSITE_STATION_MESSAGES.REGISTRAR_CEILING).toBe(`The ${name}website station ceiling is reached for now`);
  });
});
