import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppBuildsModule } from '../app-builds/app-builds.module';
import { AppBuildEntity } from '../app-builds/entities/app-build.entity';
import { AppIdentityModule } from '../app-identity/app-identity.module';
import { ApplicationsModule } from '../applications/applications.module';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApiKeyEntity } from '../auth/entities/api-key.entity';
import { BackupArtifactEntity } from '../backups/entities/backup-artifact.entity';
import { CatalogModule } from '../catalog/catalog.module';
import { CatalogInstallEntity } from '../catalog/entities/catalog-install.entity';
import { ObjectStoreShareEntity } from '../database-console/entities/object-store-share.entity';
import { KubePortForwardService } from '../database-console/services/kube-port-forward.service';
import { DnsModule } from '../dns/dns.module';
import { AppEndpointEntity } from '../dns/entities/app-endpoint.entity';
import { ClusterDnsZoneEntity } from '../dns/entities/cluster-dns-zone.entity';
import { DnsZoneReplicaEntity } from '../dns/entities/dns-zone-replica.entity';
import { DnsZoneEntity } from '../dns/entities/dns-zone.entity';
import { FluiRegistryModule } from '../flui-registry/flui-registry.module';
import { IamRoleBindingEntity } from '../iam/entities/iam-role-binding.entity';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { InfrastructureOperationEntity } from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { MessagingModule } from '../messaging/messaging.module';
import { OidcModule } from '../oidc/oidc.module';
import { RepositoriesModule } from '../repositories/repositories.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { ClusterInstancesController } from './controllers/cluster-instances.controller';
import { InstanceAddressesRemoval } from './removal/instance-addresses.removal';
import { InstanceBelongingsRemoval } from './removal/instance-belongings.removal';
import { InstanceBuildsRemoval } from './removal/instance-builds.removal';
import { EngineCopyService } from './data/real/engine-copy.service';
import { OpenStopsService } from './data/real/open-stops.service';
import { OriginalLookService } from './data/real/original-look.service';
import { OriginalSecretsService } from './data/real/original-secrets.service';
import { OriginalStopCheckService } from './data/real/original-stop-check.service';
import { OriginalStopService } from './data/real/original-stop.service';
import { RealCopyService } from './data/real/real-copy.service';
import { VolumeCopyService } from './data/real/volume-copy.service';
import { InstanceCopiesRemoval } from './removal/instance-copies.removal';
import { InstanceCredentialsRemoval } from './removal/instance-credentials.removal';
import { InstanceDnsCopies } from './removal/instance-dns-copies';
import { InstanceMembersRemoval } from './removal/instance-members.removal';
import { InstanceOutside } from './removal/instance-outside';
import { InstanceOwnership } from './removal/instance-ownership';
import { InstanceRemovalPreviewService } from './removal/instance-removal-preview.service';
import { InstanceRemovalService } from './removal/instance-removal.service';
import { InstanceSpaceRemoval } from './removal/instance-space.removal';
import { LastBackupModule } from './last-backup.module';
import { InstanceSpaceModule } from './instance-space.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ApiKeyEntity,
      AppBuildEntity,
      AppEndpointEntity,
      ApplicationEntity,
      BackupArtifactEntity,
      CatalogInstallEntity,
      ClusterDnsZoneEntity,
      ClusterEntity,
      DnsZoneEntity,
      DnsZoneReplicaEntity,
      IamRoleBindingEntity,
      InfrastructureOperationEntity,
      ObjectStoreShareEntity,
    ]),
    AppBuildsModule,
    AppIdentityModule,
    ApplicationsModule,
    CatalogModule,
    DnsModule,
    EncryptionModule,
    FluiRegistryModule,
    MessagingModule,
    OidcModule,
    RepositoriesModule,
    SharedInfrastructureModule,
    InstanceSpaceModule,
    LastBackupModule,
  ],
  controllers: [ClusterInstancesController],
  providers: [
    InstanceOwnership,
    InstanceBuildsRemoval,
    InstanceCredentialsRemoval,
    InstanceDnsCopies,
    InstanceAddressesRemoval,
    InstanceMembersRemoval,
    InstanceBelongingsRemoval,
    InstanceSpaceRemoval,
    InstanceOutside,
    InstanceCopiesRemoval,
    KubePortForwardService,
    OpenStopsService,
    OriginalStopCheckService,
    OriginalStopService,
    OriginalSecretsService,
    OriginalLookService,
    VolumeCopyService,
    EngineCopyService,
    RealCopyService,
    InstanceRemovalService,
    InstanceRemovalPreviewService,
  ],
  exports: [
    InstanceRemovalService,
    InstanceRemovalPreviewService,
    OpenStopsService,
    OriginalStopCheckService,
    OriginalStopService,
    RealCopyService,
  ],
})
export class InstanceRemovalModule {}
