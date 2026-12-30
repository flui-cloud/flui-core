import { ValidateBy, ValidationOptions } from 'class-validator';
import { CloudProvider } from '../enums/cloud-provider.enum';
import type { BillingRules } from '../module-host/contract.generated';

/** What the rest of Flui has to know about a provider it has no code for. */
export interface ModuleProvider {
  name: string;
  /** Whether the provider keeps the firewall, rather than the servers. */
  managedFirewall: boolean;
  /** Unknown when the module does not say. */
  billsStoppedServers?: boolean;
  /** As the module states it; absent where it publishes no price. */
  billing?: BillingRules;
}

const fromModules = new Map<string, ModuleProvider>();

/** A provider this installation has only because its module is here. */
export function addModuleProvider(
  provider: string,
  facts: ModuleProvider,
): void {
  fromModules.set(provider, facts);
}

export function moduleProvider(provider: string): ModuleProvider | undefined {
  return fromModules.get(provider);
}

export function isModuleProvider(provider: string): boolean {
  return fromModules.has(provider);
}

/** The providers of this repository, then the ones that came as a module. */
export function knownProviders(): CloudProvider[] {
  return [
    ...Object.values(CloudProvider),
    ...fromModules.keys(),
  ] as CloudProvider[];
}

export function isKnownProvider(provider: unknown): provider is CloudProvider {
  return knownProviders().includes(provider as CloudProvider);
}

/** In place of the validator for an enum, which knows nothing of modules. */
export function IsKnownProvider(options?: ValidationOptions) {
  return ValidateBy(
    {
      name: 'isKnownProvider',
      validator: {
        validate: isKnownProvider,
        defaultMessage: (args) =>
          `${args?.property} must be one of: ${knownProviders().join(', ')}`,
      },
    },
    options,
  );
}
