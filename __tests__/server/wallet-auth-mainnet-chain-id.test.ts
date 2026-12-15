import { describe, expect, it } from '@jest/globals';

const {
  buildWalletLoginMessage,
  createWalletAuthService,
  buildEd25519WalletLoginMessage,
  buildSessionKeyWalletLoginMessage,
  resolveWalletAuthChainId,
  walletLoginPurpose,
} = require('../../server/routes/wallet-auth-service');

// Mainnet launch (2027-01-01): chain id "111" (DECISIONS 1af976e), network "mainnet". The chain id is an opaque
// string end to end; "001" stays as the leading-zero case (Number("001") is 1).
const common = {
  address: '0x1212121212121212121212121212121212121212',
  origin: 'https://mainnet.example.org',
  nonce: 'ab'.repeat(32),
  issuedAt: '2027-01-01T18:00:00.000Z',
  expirationTime: '2027-01-01T18:05:00.000Z',
};

describe('wallet login chain id is an opaque string (mainnet "111")', () => {
  it('keeps the id exactly: "111", and a leading zero is never dropped ("001" is not 1)', () => {
    expect(resolveWalletAuthChainId('111')).toBe('111');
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

  it('the ed25519 challenge names chain 111 and mainnet', () => {
    const message = buildEd25519WalletLoginMessage({ ...common, chainId: '111', network: 'mainnet' });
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
      'Chain ID: 111',
      'Network: mainnet',
      `Nonce: ${common.nonce}`,
      `Issued At: ${common.issuedAt}`,
      `Expiration Time: ${common.expirationTime}`,
    ]);
  });

  it('the device-key challenge names mainnet too', () => {
    const message = buildSessionKeyWalletLoginMessage({
      ...common, chainId: '111', network: 'mainnet', sessionPublicKey: 'cd'.repeat(32),
    });
    expect(message).toContain('\nSign in to WRFCoin Mainnet.\n');
    expect(message).toContain('\nChain ID: 111\n');
  });

  it('testnet challenges are byte-for-byte unchanged', () => {
    expect(walletLoginPurpose('testnet')).toBe('Sign in to WRFCoin Testnet.');
    const message = buildEd25519WalletLoginMessage({ ...common, chainId: '888', network: 'testnet' });
    expect(message).toContain('\nSign in to WRFCoin Testnet.\n');
    expect(message).toContain('\nChain ID: 888\nNetwork: testnet\n');
  });

  it('the default (EVM) challenge names mainnet too; testnet bytes unchanged (Codex repro)', async () => {
    const store = new Map<string, string>();
    const redis = {
      eval: async (_script: string, _n: number, ...args: string[]) => { store.set(args[2], args[5]); return [1]; },
      get: async (k: string) => store.get(k) ?? null,
      del: async () => 1,
    };
    const service = createWalletAuthService({
      jwtSecret: 'a'.repeat(32),
      redis,
      walletAuthOrigin: 'https://mainnet.example.org',
      walletAuthChainId: '111',
      walletAuthNetwork: 'mainnet',
    });
    const challenge = await service.generateNonce('0x1212121212121212121212121212121212121212');
    expect(challenge.message).toContain('\nSign in to WRFCoin Mainnet.\n');
    expect(challenge.message).toContain('\nChain ID: 111\n');
    expect(challenge.message).not.toContain('Testnet');

    const testnet = buildWalletLoginMessage({ ...common, chainId: '888' });
    expect(testnet).toContain('\nSign in to WRFCoin Testnet.\n');
    expect(buildWalletLoginMessage({ ...common, chainId: '888', network: 'testnet' })).toBe(testnet);
  });
});
