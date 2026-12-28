import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { CAKeypairEntity } from '../access/entities/ca-keypair.entity';
import { ActionCycleModule } from '../action-cycle/action-cycle.module';
import { AccessRequestEntity } from '../iam/entities/access-request.entity';
import { IamModule } from '../iam/iam.module';
import { IamRoleBindingEntity } from '../iam/entities/iam-role-binding.entity';
import { ClusterNodeEntity } from '../infrastructure/clusters/entities/cluster-node.entity';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { NodeMaintenanceModule } from '../node-maintenance/node-maintenance.module';
import { AlertEventEntity } from '../observability/entities/alert-event.entity';
import { ObservabilityModule } from '../observability/observability.module';
import { ReleaseManifestService } from '../platform-updates/services/release-manifest.service';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { SecurityInventoryController } from './security-inventory.controller';
import { SecurityInventoryService } from './security-inventory.service';
import { SecurityOverviewController } from './security-overview.controller';
import { SecurityOverviewService } from './security-overview.service';
import { SecurityUpdateNoticeService } from './security-update-notice.service';
import { VulnerabilityFeedService } from './vulnerability-feed.service';
import { NodeAccessAddressEntity } from './node-access/node-access-address.entity';
import { NodeAccessService } from './node-access/node-access.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ClusterEntity,
      CAKeypairEntity,
      AccessRequestEntity,
      IamRoleBindingEntity,
      ClusterNodeEntity,
      AlertEventEntity,
      NodeAccessAddressEntity,
      ApplicationEntity,
    ]),
    SharedInfrastructureModule,
    EncryptionModule,
    NodeMaintenanceModule,
    ActionCycleModule,
    IamModule,
    ObservabilityModule,
  ],
  controllers: [SecurityInventoryController, SecurityOverviewController],
  providers: [
    SecurityInventoryService,
    VulnerabilityFeedService,
    SecurityOverviewService,
    ReleaseManifestService,
    NodeAccessService,
    SecurityUpdateNoticeService,
  ],
  exports: [SecurityInventoryService],
})
export class SecurityModule {}
