import { providerName } from './provider-name';

export interface CloudServer {
  name: string;
  id: string;
}

export interface LeftAtProvider {
  kind: 'server' | 'volume' | 'ssh-key' | 'firewall' | 'network';
  name: string;
  id?: string;
  /** What the provider last said about it, when it was asked. */
  status?: string;
}

const WORDS: Record<LeftAtProvider['kind'], string> = {
  server: 'server',
  volume: 'disk',
  'ssh-key': 'SSH key',
  firewall: 'firewall',
  network: 'private network',
};

/** How a cluster deletion ended, naming whatever is left for the person to remove. */
export function clusterDeletedMessage(
  provider: string,
  left: readonly LeftAtProvider[],
): string {
  if (left.length === 0) return 'Cluster deleted successfully';
  const what = left
    .map(({ kind, name }) => `${WORDS[kind]} ${name}`)
    .join(', ');
  const billed = left.some(({ kind }) => kind === 'server' || kind === 'volume')
    ? ', and possibly still billed'
    : '';
  return `Cluster removed from Flui. Not confirmed gone at ${providerName(provider)}${billed}: ${what}.`;
}
