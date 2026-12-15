import { describe, expect, it } from '@jest/globals';

const {
  buildEd25519WalletLoginMessage,
  buildSessionKeyWalletLoginMessage,
  resolveWalletAuthChainId,
  walletLoginPurpose,
} = require('../../server/routes/wallet-auth-service');

// Mainnet launch (2027-01-01): chain id "001", network "mainnet". The chain id is an opaque string end to end.
const common = {
  address: '0x1212121212121212121212121212121212121212',
  origin: 'https://mainnet.example.org',
  nonce: 'ab'.repeat(32),
  issuedAt: '2027-01-01T18:00:00.000Z',
  expirationTime: '2027-01-01T18:05:00.000Z',
};

describe('wallet login chain id is an opaque string (mainnet "001")', () => {
  it('keeps "001" exactly; never 1', () => {
    expect(resolveWalletAuthChainId('001')).toBe('001');
    expect(resolveWalletAuthChainId(' 001 ')).toBe('001');
    expect(resolveWalletAuthChainId('888')).toBe('888');
    expect(resolveWalletAuthChainId(888)).toBe('888');
  });

  it('refuses an empty or malformed chain id', () => {
    for (const bad of ['', '   ', '0 01', 'a/b', 'x'.repeat(65)]) {
      expect(() => resolveWalletAuthChainId(bad)).toThrow('wallet auth chain ID');
    }
  });

  it('the ed25519 challenge names chain 001 and mainnet', () => {
    const message = buildEd25519WalletLoginMessage({ ...common, chainId: '001', network: 'mainnet' });
    expect(message.split('\n')).toEqual([
      'wrfcoin_wallet_login_ed25519_v1',
      'mainnet.example.org wants you to sign in with your WRFCoin ed25519 account:',
      common.address,
      '',
      'Sign in to WRFCoin Mainnet.',
      '',
      'URI: https://mainnet.example.org',
      'Version: 1',
      'Scheme: ed25519',
      'Chain ID: 001',
      'Network: mainnet',
      `Nonce: ${common.nonce}`,
      `Issued At: ${common.issuedAt}`,
      `Expiration Time: ${common.expirationTime}`,
    ]);
  });

  it('the device-key challenge names mainnet too', () => {
    const message = buildSessionKeyWalletLoginMessage({
      ...common, chainId: '001', network: 'mainnet', sessionPublicKey: 'cd'.repeat(32),
    });
    expect(message).toContain('\nSign in to WRFCoin Mainnet.\n');
    expect(message).toContain('\nChain ID: 001\n');
  });

  it('testnet challenges are byte-for-byte unchanged', () => {
    expect(walletLoginPurpose('testnet')).toBe('Sign in to WRFCoin Testnet.');
    const message = buildEd25519WalletLoginMessage({ ...common, chainId: '888', network: 'testnet' });
    expect(message).toContain('\nSign in to WRFCoin Testnet.\n');
    expect(message).toContain('\nChain ID: 888\nNetwork: testnet\n');
  });
});
