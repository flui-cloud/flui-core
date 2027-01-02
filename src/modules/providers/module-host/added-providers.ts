import { Logger } from '@nestjs/common';
import { addStorageKind } from '../../storage/utils/storage-kinds';
import { addDnsProvider, markBetaDns } from '../core/known-dns-providers';
import { addModuleProvider } from '../core/known-providers';
import {
  CapabilitiesProviderRegistration,
  CloudProviderRegistration,
  FirewallProviderRegistration,
} from '../core/tokens';
import { CloudProvider } from '../enums/cloud-provider.enum';
import { IFirewallProvider } from '../interfaces/firewall-provider.interface';
import { ModuleCapabilities } from './module-capabilities';
import { ModuleCloudProvider } from './module-cloud-provider';
import { ModuleDnsSource, moduleDnsOf } from './module-dns';
import { ModuleFirewall } from './module-firewall';
import { ModuleStorage, factsOf, moduleStorageOf } from './module-storage';
import {
  GatewayAccess,
  ModuleGateway,
  ProviderModules,
} from './provider-modules';

export const ADDED_PROVIDERS = 'ADDED_PROVIDERS';

/** The providers that exist here only because their module is installed. */
export class AddedProviders {
  readonly providers: CloudProvider[] = [];
  readonly cloud: CloudProviderRegistration[] = [];
  readonly capabilities: CapabilitiesProviderRegistration[] = [];
  /** Only the ones that keep the firewall themselves. */
  readonly firewalls: FirewallProviderRegistration[] = [];
  /** The storages backups can be kept in with a key of their own. */
  readonly storages: ModuleStorage[] = [];
  /** The ones that keep domains. */
  readonly dns: ModuleDnsSource[] = [];

  /** `ownCode` are the modules of providers Flui knows, for what only they do. */
  static async find(
    modules: ProviderModules | undefined,
    access: GatewayAccess,
    ownCode: (ModuleGateway | null)[] = [],
  ): Promise<AddedProviders> {
    const found = new AddedProviders();
    for (const gateway of ownCode) if (gateway) found.keepDomains(gateway);
    const logger = new Logger('ProviderModules');
    const gateways = await modules
      ?.openAdded(Object.values(CloudProvider), access)
      .catch((error: Error) => {
        logger.error(`The provider modules were not read: ${error.message}`);
        return [];
      });
    for (const gateway of gateways ?? []) {
      const provider = gateway.descriptor.id as CloudProvider;
      found.providers.push(provider);
      found.cloud.push({
        provider,
        service: new ModuleCloudProvider(gateway),
      });
      found.capabilities.push({
        provider,
        service: new ModuleCapabilities(gateway),
      });
      if (gateway.has('firewalls.create')) {
        found.firewalls.push({
          provider,
          service: new ModuleFirewall(gateway),
        });
      }
      const storage = moduleStorageOf(gateway.descriptor);
      if (storage) {
        found.storages.push(storage);
        addStorageKind(provider, factsOf(storage));
      }
      found.keepDomains(gateway);
      const { name, billing } = gateway.descriptor;
      addModuleProvider(provider, {
        name,
        managedFirewall: gateway.has('firewalls.create'),
        billsStoppedServers: billing?.stoppedServersBilled,
        billing,
      });
      logger.log(
        `${gateway.descriptor.name} ${gateway.descriptor.version} is available`,
      );
    }
    return found;
  }

  private keepDomains(gateway: ModuleGateway): void {
    const dns = moduleDnsOf(gateway);
    if (!dns) return;
    this.dns.push(dns);
    addDnsProvider(dns.provider);
    if (gateway.descriptor.beta?.includes('dns')) markBetaDns(dns.provider);
  }

  firewallOf(provider: CloudProvider): IFirewallProvider | undefined {
    return this.firewalls.find((one) => one.provider === provider)?.service;
  }
}
