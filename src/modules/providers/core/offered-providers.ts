import { CloudProvider } from '../enums/cloud-provider.enum';
import { isModuleProvider } from './known-providers';

const OFFERED: readonly string[] = [
  CloudProvider.HETZNER,
  CloudProvider.SCALEWAY,
  CloudProvider.OVH,
];

export const PROVIDER_NOT_OFFERED = 'PROVIDER_NOT_OFFERED';

/** The providers Flui buys machines from. */
export function isProviderOffered(provider: string): boolean {
  return OFFERED.includes(provider) || isModuleProvider(provider);
}

/** Neither bought from nor a server the person already owns. */
export function isUnofferedProvider(provider: string): boolean {
  return provider !== CloudProvider.BYOS && !isProviderOffered(provider);
}

export function providerNotOfferedReason(provider: string): string {
  return (
    `Flui does not buy machines at ${provider}. A server you rent there, or any ` +
    'machine of yours, becomes a cluster as a server you already own: ' +
    '`flui cluster create <name> --provider byos --host <address>`, or ' +
    'Create cluster → A server you already own in the dashboard.'
  );
}
