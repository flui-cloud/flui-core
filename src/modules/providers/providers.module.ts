import { Global, Module, forwardRef } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CredentialProviderService } from './services/credential-provider.service';
import { ProviderCredentialsRepository } from '../access/repositories/provider-credentials.repository';
import { ApiTokenRepository } from '../access/repositories/api-token.repository';
import { ProviderCredentialsEntity } from '../access/entities/credentials.entity';
import { ApiTokenEntity } from '../access/entities/api-token.entity';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { VNetSubnetEntity } from '../infrastructure/vnets/entities/vnet-subnet.entity';
import { ProviderFirewallsController } from './controllers/provider-firewalls.controller';
import { ProviderSchemasController } from './controllers/provider-schemas.controller';
import { AccessModule } from '../access/access.module';
import { ProviderCoreModule } from './provider-core.module';
import { ProviderModulesModule } from './module-host/provider-modules.module';
import { CommonModule } from '../common/common.module';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { HetznerProviderModule } from './implementations/hetzner/hetzner-provider.module';
import { HetznerObjectStorageModule } from './implementations/hetzner/object-storage/hetzner-object-storage.module';
import { ContaboProviderModule } from './implementations/contabo/contabo-provider.module';
import { ScalewayProviderModule } from './implementations/scaleway/scaleway-provider.module';
import { ScalewayObjectStorageModule } from './implementations/scaleway/object-storage/scaleway-object-storage.module';
import { OvhObjectStorageModule } from './implementations/ovh/object-storage/ovh-object-storage.module';
import { StorageModule } from '../storage/storage.module';
import { OvhProviderModule } from './implementations/ovh/ovh-provider.module';
import { ProviderFactory } from './core/factories/provider.factory';
import { FirewallProviderFactory } from './core/factories/firewall-provider.factory';
import { NftablesFirewallBackend } from './core/firewall/nftables-firewall.backend';
import { HostCommandService } from './core/host/host-command.service';
import { NativeSSHConnectionService } from '../terminal/services/native-ssh-connection.service';
import { IFirewallProvider } from './interfaces/firewall-provider.interface';
import { DnsProviderFactory } from './core/factories/dns-provider.factory';
import { CapabilitiesProviderFactory } from './core/factories/capabilities-provider.factory';
import { VolumeExportFactory } from './core/factories/volume-export.factory';
import { ObjectStorageProvisionerFactory } from '../storage/factories/object-storage-provisioner.factory';
import { ObjectStoragePresetsService } from '../storage/services/object-storage-presets.service';
import { OvhObjectStoragePreset } from './implementations/ovh/object-storage/ovh-object-storage.preset';
import { ScalewayObjectStoragePreset } from './implementations/scaleway/object-storage/scaleway-object-storage.preset';
import { HetznerObjectStoragePreset } from './implementations/hetzner/object-storage/hetzner-object-storage.preset';
import {
  GenericS3ObjectStoragePreset,
  MinioObjectStoragePreset,
} from '../storage/presets/self-hosted-object-storage.presets';
import { StorageBackendProvider } from '../storage/enums/storage-backend-provider.enum';
import { HetznerObjectStorageProvisioner } from './implementations/hetzner/object-storage/hetzner-object-storage.provisioner';
import { ScalewayObjectStorageProvisioner } from './implementations/scaleway/object-storage/scaleway-object-storage.provisioner';
import { OvhObjectStorageProvisioner } from './implementations/ovh/object-storage/ovh-object-storage.provisioner';
import { VolumeExportService } from './services/volume-export.service';
import { HetznerCapabilitiesService } from './implementations/hetzner/hetzner-capabilities.service';
import { ContaboCapabilitiesService } from './implementations/contabo/contabo-capabilities.service';
import { ScalewayCapabilitiesService } from './implementations/scaleway/scaleway-capabilities.service';
import { ByosCapabilitiesService } from './implementations/byos/byos-capabilities.service';
import { OvhCapabilitiesService } from './implementations/ovh/ovh-capabilities.service';
import { OvhProviderService } from './implementations/ovh/ovh-provider.service';
import { HetznerProviderService } from './services/hetzner-provider.service';
import { HetznerFirewallService } from './services/hetzner-firewall.service';
import { HetznerDnsService } from './services/hetzner-dns.service';
import { ContaboProviderService } from './services/contabo-provider.service';

import { ScalewayProviderService } from './implementations/scaleway/scaleway-provider.service';
import { ScalewayFirewallService } from './implementations/scaleway/scaleway-firewall.service';
import { ScalewayDnsService } from './implementations/scaleway/scaleway-dns.service';
import { HetznerBootstrapSeeder } from './implementations/hetzner/hetzner-bootstrap-seeder.service';
import { ScalewayBootstrapSeeder } from './implementations/scaleway/scaleway-bootstrap-seeder.service';
import { OvhBootstrapSeeder } from './implementations/ovh/ovh-bootstrap-seeder.service';
import {
  FirewallProviderRegistration,
  PROVIDER_BOOTSTRAP_SEEDER_REGISTRY,
  ProviderBootstrapSeederRegistration,
} from './core/tokens';
import { CloudProvider } from './enums/cloud-provider.enum';
import { ICredentialProvider } from './interfaces/credential-provider.interface';
import { ADDED_PROVIDERS, AddedProviders } from './module-host/added-providers';
import {
  PROVIDER_MODULES,
  ProviderModules,
} from './module-host/provider-modules';
import { DnsProvider } from './enums/dns-provider.enum';

@Global()
@Module({
  imports: [
    ConfigModule,
    TypeOrmModule.forFeature([
      ProviderCredentialsEntity,
      ApiTokenEntity,
      ClusterEntity,
      VNetSubnetEntity,
    ]),
    ProviderCoreModule,
    ProviderModulesModule,
    CommonModule,
    SharedInfrastructureModule,
    forwardRef(() => AccessModule),
    HetznerProviderModule,
    HetznerObjectStorageModule,
    ContaboProviderModule,
    ScalewayProviderModule,
    ScalewayObjectStorageModule,
    OvhObjectStorageModule,
    OvhProviderModule,
    StorageModule,
  ],
  controllers: [ProviderFirewallsController, ProviderSchemasController],
  providers: [
    ProviderCredentialsRepository,
    ApiTokenRepository,
    CredentialProviderService,
    {
      provide: 'ICredentialProvider',
      useExisting: CredentialProviderService,
    },
    ByosCapabilitiesService,
    {
      provide: ADDED_PROVIDERS,
      useFactory: (
        credentials: ICredentialProvider,
        modules?: ProviderModules,
      ) => AddedProviders.find(modules, { credentials }),
      inject: [
        'ICredentialProvider',
        { token: PROVIDER_MODULES, optional: true },
      ],
    },
    {
      provide: ProviderFactory,
      useFactory: (
        hetzner: HetznerProviderService,
        contabo: ContaboProviderService,
        scaleway: ScalewayProviderService,
        ovh: OvhProviderService,
        added: AddedProviders,
      ) =>
        new ProviderFactory([
          { provider: CloudProvider.HETZNER, service: hetzner },
          { provider: CloudProvider.CONTABO, service: contabo },
          { provider: CloudProvider.SCALEWAY, service: scaleway },
          { provider: CloudProvider.OVH, service: ovh },
          ...added.cloud,
        ]),
      inject: [
        HetznerProviderService,
        ContaboProviderService,
        ScalewayProviderService,
        OvhProviderService,
        ADDED_PROVIDERS,
      ],
    },
    NativeSSHConnectionService,
    HostCommandService,
    NftablesFirewallBackend,
    {
      provide: FirewallProviderFactory,
      useFactory: (
        hetzner: HetznerFirewallService,
        scaleway: ScalewayFirewallService,
        nftables: NftablesFirewallBackend,
        capabilities: CapabilitiesProviderFactory,
        added: AddedProviders,
      ) => {
        const managedApi: Partial<Record<CloudProvider, IFirewallProvider>> = {
          [CloudProvider.HETZNER]: hetzner,
          [CloudProvider.SCALEWAY]: scaleway,
        };
        const registrations: FirewallProviderRegistration[] = [];
        for (const provider of [
          CloudProvider.HETZNER,
          CloudProvider.SCALEWAY,
          CloudProvider.CONTABO,
          CloudProvider.OVH,
          CloudProvider.BYOS,
          ...added.providers,
        ]) {
          const backend = capabilities
            .getCapabilitiesService(provider)
            .getStaticCapabilities().firewall.backend;
          if (backend === 'host-nftables') {
            registrations.push({ provider, service: nftables });
          } else if (backend === 'managed-api') {
            const service = managedApi[provider] ?? added.firewallOf(provider);
            if (service) registrations.push({ provider, service });
          }
        }
        return new FirewallProviderFactory(registrations);
      },
      inject: [
        HetznerFirewallService,
        ScalewayFirewallService,
        NftablesFirewallBackend,
        CapabilitiesProviderFactory,
        ADDED_PROVIDERS,
      ],
    },
    {
      provide: DnsProviderFactory,
      useFactory: (hetzner: HetznerDnsService, scaleway: ScalewayDnsService) =>
        new DnsProviderFactory([
          { provider: DnsProvider.HETZNER, service: hetzner },
          { provider: DnsProvider.SCALEWAY, service: scaleway },
        ]),
      inject: [HetznerDnsService, ScalewayDnsService],
    },
    {
      provide: CapabilitiesProviderFactory,
      useFactory: (
        hetzner: HetznerCapabilitiesService,
        contabo: ContaboCapabilitiesService,
        scaleway: ScalewayCapabilitiesService,
        byos: ByosCapabilitiesService,
        ovh: OvhCapabilitiesService,
        added: AddedProviders,
      ) =>
        new CapabilitiesProviderFactory([
          { provider: CloudProvider.HETZNER, service: hetzner },
          { provider: CloudProvider.CONTABO, service: contabo },
          { provider: CloudProvider.SCALEWAY, service: scaleway },
          { provider: CloudProvider.BYOS, service: byos },
          { provider: CloudProvider.OVH, service: ovh },
          ...added.capabilities,
        ]),
      inject: [
        HetznerCapabilitiesService,
        ContaboCapabilitiesService,
        ScalewayCapabilitiesService,
        ByosCapabilitiesService,
        OvhCapabilitiesService,
        ADDED_PROVIDERS,
      ],
    },
    VolumeExportService,
    {
      provide: ObjectStoragePresetsService,
      useFactory: (
        scaleway: ScalewayObjectStoragePreset,
        ovh: OvhObjectStoragePreset,
        hetzner: HetznerObjectStoragePreset,
        minio: MinioObjectStoragePreset,
        generic: GenericS3ObjectStoragePreset,
      ) =>
        new ObjectStoragePresetsService([
          scaleway,
          ovh,
          hetzner,
          minio,
          generic,
        ]),
      inject: [
        ScalewayObjectStoragePreset,
        OvhObjectStoragePreset,
        HetznerObjectStoragePreset,
        MinioObjectStoragePreset,
        GenericS3ObjectStoragePreset,
      ],
    },
    {
      provide: ObjectStorageProvisionerFactory,
      useFactory: (
        hetzner: HetznerObjectStorageProvisioner,
        scaleway: ScalewayObjectStorageProvisioner,
        ovh: OvhObjectStorageProvisioner,
      ) =>
        new ObjectStorageProvisionerFactory([
          {
            provider: StorageBackendProvider.HETZNER_OBJECT_STORAGE,
            provisioner: hetzner,
          },
          {
            provider: StorageBackendProvider.SCALEWAY_OBJECT_STORAGE,
            provisioner: scaleway,
          },
          {
            provider: StorageBackendProvider.OVH_OBJECT_STORAGE,
            provisioner: ovh,
          },
        ]),
      inject: [
        HetznerObjectStorageProvisioner,
        ScalewayObjectStorageProvisioner,
        OvhObjectStorageProvisioner,
      ],
    },
    {
      provide: VolumeExportFactory,
      useFactory: (universal: VolumeExportService, added: AddedProviders) =>
        new VolumeExportFactory([
          { provider: CloudProvider.HETZNER, service: universal },
          { provider: CloudProvider.SCALEWAY, service: universal },
          { provider: CloudProvider.CONTABO, service: universal },
          { provider: CloudProvider.BYOS, service: universal },
          { provider: CloudProvider.OVH, service: universal },
          ...added.providers.map((provider) => ({
            provider,
            service: universal,
          })),
        ]),
      inject: [VolumeExportService, ADDED_PROVIDERS],
    },
    {
      provide: PROVIDER_BOOTSTRAP_SEEDER_REGISTRY,
      useFactory: (
        hetzner: HetznerBootstrapSeeder,
        scaleway: ScalewayBootstrapSeeder,
        ovh: OvhBootstrapSeeder,
      ): ProviderBootstrapSeederRegistration[] => [
        { provider: CloudProvider.HETZNER, service: hetzner },
        { provider: CloudProvider.SCALEWAY, service: scaleway },
        { provider: CloudProvider.OVH, service: ovh },
      ],
      inject: [
        HetznerBootstrapSeeder,
        ScalewayBootstrapSeeder,
        OvhBootstrapSeeder,
      ],
    },
  ],
  exports: [
    ProviderCoreModule,
    CredentialProviderService,
    'ICredentialProvider',
    HetznerProviderModule,
    HetznerObjectStorageModule,
    ContaboProviderModule,
    ScalewayProviderModule,
    ScalewayObjectStorageModule,
    OvhObjectStorageModule,
    OvhProviderModule,
    ProviderFactory,
    FirewallProviderFactory,
    DnsProviderFactory,
    CapabilitiesProviderFactory,
    VolumeExportFactory,
    ObjectStorageProvisionerFactory,
    ObjectStoragePresetsService,
    PROVIDER_BOOTSTRAP_SEEDER_REGISTRY,
    HostCommandService,
    NftablesFirewallBackend,
  ],
})
export class ProvidersModule {}
