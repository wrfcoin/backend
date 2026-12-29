/** Release pins. The genesis hash is the actual block one on this chain. */
export function canonicalHash(value: unknown): string | null {
  if (typeof value !== 'string' || !/^(?:0x)?[0-9a-fA-F]{64}$/.test(value)) return null;
  const hash = value.slice(-64).toLowerCase();
  return /^0+$/.test(hash) ? null : hash;
}

export type Identity = { chain: string; network: string; genesis: string };

export function expectedIdentity(): Identity | null {
  const chain = process.env.WRFCOIN_CHAIN_ID;
  const network = process.env.WRFCOIN_NETWORK_ID;
  const genesis = canonicalHash(process.env.WRFCOIN_GENESIS_HASH);
  if (!genesis || !chain || !/^[A-Za-z0-9_-]{1,32}$/.test(chain)) return null;
  if (!network || network !== (chain === '111' ? 'mainnet' : 'testnet')) return null;
  return { chain, network, genesis };
}

/** Supply and station progress only. Never use this exception for authorization. */
export type DisplayIdentity = Identity | { chain: '888'; network: 'testnet'; genesis: null };

export function displayIdentity(): DisplayIdentity | null {
  if (process.env.WRFCOIN_GENESIS_HASH === undefined
      && process.env.WRFCOIN_CHAIN_ID === '888' && process.env.WRFCOIN_NETWORK_ID === 'testnet') {
    return { chain: '888', network: 'testnet', genesis: null };
  }
  return expectedIdentity();
}

export function matchesDisplayIdentity(
  identity: DisplayIdentity, chain: unknown, network: unknown, genesis: unknown,
): boolean {
  return chain === identity.chain && network === identity.network
    && (identity.genesis === null || canonicalHash(genesis) === identity.genesis);
}
