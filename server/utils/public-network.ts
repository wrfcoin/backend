/**
 * The name of the public network this server is configured for, for text people read.
 *
 * Both WRFCOIN_CHAIN_ID and WRFCOIN_NETWORK_ID must name one known public pair. Anything else, including an
 * unset variable, is null: the caller then uses wording that names no network. The chain id is compared as
 * text, never as a number.
 */
export type PublicNetwork = 'testnet' | 'mainnet';

export function configuredPublicNetwork(env: Record<string, string | undefined> = process.env): PublicNetwork | null {
  const chainId = env.WRFCOIN_CHAIN_ID?.trim();
  const networkId = env.WRFCOIN_NETWORK_ID?.trim();
  if (chainId === '888' && networkId === 'testnet') return 'testnet';
  if (chainId === '111' && networkId === 'mainnet') return 'mainnet';
  return null;
}

/** "The testnet bond ceiling…", "The Mainnet bond ceiling…", or just "The bond ceiling…". */
export function theNetwork(noun: string, env: Record<string, string | undefined> = process.env): string {
  const network = configuredPublicNetwork(env);
  return `The ${network === 'mainnet' ? 'Mainnet ' : network === 'testnet' ? 'testnet ' : ''}${noun}`;
}
