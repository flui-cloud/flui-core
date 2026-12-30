import { moduleProvider } from '../../../providers/core/known-providers';

const NAMES: Record<string, string> = {
  hetzner: 'Hetzner Cloud',
  scaleway: 'Scaleway',
  ovh: 'OVHcloud',
  contabo: 'Contabo',
};

/** The provider as a person knows it. */
export function providerName(provider: string): string {
  return NAMES[provider] ?? moduleProvider(provider)?.name ?? provider;
}
