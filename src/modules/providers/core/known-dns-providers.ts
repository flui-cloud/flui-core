import { ValidateBy, ValidationOptions } from 'class-validator';
import { DnsProvider } from '../enums/dns-provider.enum';

/** How the API describes one: the list depends on the modules installed. */
export const DNS_PROVIDER_WORDS =
  'Who keeps the domain, as `GET /dns/zones/providers/list` lists them';

const fromModules = new Set<DnsProvider>();

/** The DNS of a provider this installation has because its module is here. */
export function addDnsProvider(provider: string): DnsProvider {
  fromModules.add(provider as DnsProvider);
  return provider as DnsProvider;
}

export function knownDnsProviders(): DnsProvider[] {
  return [...new Set([...Object.values(DnsProvider), ...fromModules])];
}

const beta = new Set<string>();

export function markBetaDns(provider: string): void {
  beta.add(provider);
}

/** Its module offers its DNS as beta. */
export function isBetaDns(provider: string): boolean {
  return beta.has(provider);
}

/** In place of the validator for an enum, which knows nothing of modules. */
export function IsDnsProvider(options?: ValidationOptions) {
  return ValidateBy(
    {
      name: 'isDnsProvider',
      validator: {
        validate: (provider) => knownDnsProviders().includes(provider),
        defaultMessage: (args) =>
          `${args?.property} must be one of: ${knownDnsProviders().join(', ')}`,
      },
    },
    options,
  );
}
