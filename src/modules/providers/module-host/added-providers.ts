import { Logger } from '@nestjs/common';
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
import { ModuleFirewall } from './module-firewall';
import { GatewayAccess, ProviderModules } from './provider-modules';

export const ADDED_PROVIDERS = 'ADDED_PROVIDERS';

/** The providers that exist here only because their module is installed. */
export class AddedProviders {
  readonly providers: CloudProvider[] = [];
  readonly cloud: CloudProviderRegistration[] = [];
  readonly capabilities: CapabilitiesProviderRegistration[] = [];
  /** Only the ones that keep the firewall themselves. */
  readonly firewalls: FirewallProviderRegistration[] = [];

  static async find(
    modules: ProviderModules | undefined,
    access: GatewayAccess,
  ): Promise<AddedProviders> {
    const found = new AddedProviders();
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

  firewallOf(provider: CloudProvider): IFirewallProvider | undefined {
    return this.firewalls.find((one) => one.provider === provider)?.service;
  }
}
