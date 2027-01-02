import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CloudProvider } from '../../enums/cloud-provider.enum';
import { OvhProviderService } from './ovh-provider.service';
import { OvhCapabilitiesService } from './ovh-capabilities.service';
import { OvhBootstrapSeeder } from './ovh-bootstrap-seeder.service';
import { ICredentialProvider } from '../../interfaces/credential-provider.interface';
import { ModuleCapabilities } from '../../module-host/module-capabilities';
import { ModuleCloudProvider } from '../../module-host/module-cloud-provider';
import {
  ModuleGateway,
  PROVIDER_MODULES,
} from '../../module-host/provider-modules';
import { OVH_GATEWAY, ovhGateway } from './ovh-gateway';
import {
  CLOUD_PROVIDER_REGISTRY,
  CAPABILITIES_PROVIDER_REGISTRY,
  CloudProviderRegistration,
  CapabilitiesProviderRegistration,
  multiProvider,
} from '../../core/tokens';

/**
 * OVH provider module — OpenStack (Nova/Neutron) under the hood, via
 * @flui-cloud/infra. No firewall/DNS registration here: OVH's firewall
 * capability resolves to 'host-nftables' (see OvhCapabilitiesService), which
 * ProvidersModule already routes through the shared NftablesFirewallBackend
 * for any provider declaring that backend; its domains come from the module,
 * through AddedProviders.
 */
@Module({
  providers: [
    {
      provide: OVH_GATEWAY,
      useFactory: ovhGateway,
      inject: [
        ConfigService,
        'ICredentialProvider',
        { token: PROVIDER_MODULES, optional: true },
      ],
    },
    {
      provide: OvhProviderService,
      useFactory: (
        gateway: ModuleGateway | null,
        config: ConfigService,
        credentials: ICredentialProvider,
      ) =>
        gateway
          ? new ModuleCloudProvider(gateway)
          : new OvhProviderService(config, credentials),
      inject: [OVH_GATEWAY, ConfigService, 'ICredentialProvider'],
    },
    {
      provide: OvhCapabilitiesService,
      useFactory: (
        gateway: ModuleGateway | null,
        config: ConfigService,
        credentials: ICredentialProvider,
      ) =>
        gateway
          ? new ModuleCapabilities(gateway)
          : new OvhCapabilitiesService(config, credentials),
      inject: [OVH_GATEWAY, ConfigService, 'ICredentialProvider'],
    },
    OvhBootstrapSeeder,

    multiProvider<CapabilitiesProviderRegistration>({
      provide: CAPABILITIES_PROVIDER_REGISTRY,
      useFactory: (
        s: OvhCapabilitiesService,
      ): CapabilitiesProviderRegistration => ({
        provider: CloudProvider.OVH,
        service: s,
      }),
      inject: [OvhCapabilitiesService],
      multi: true,
    }),

    multiProvider<CloudProviderRegistration>({
      provide: CLOUD_PROVIDER_REGISTRY,
      useFactory: (s: OvhProviderService): CloudProviderRegistration => ({
        provider: CloudProvider.OVH,
        service: s,
      }),
      inject: [OvhProviderService],
      multi: true,
    }),
  ],
  exports: [
    OVH_GATEWAY,
    OvhProviderService,
    OvhCapabilitiesService,
    OvhBootstrapSeeder,
    CLOUD_PROVIDER_REGISTRY,
    CAPABILITIES_PROVIDER_REGISTRY,
  ],
})
export class OvhProviderModule {}
