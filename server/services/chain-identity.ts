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
