import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { SharedInfrastructureModule } from '../../infrastructure/shared/shared-infrastructure.module';
import { EncryptionModule } from '../../shared/encryption/encryption.module';
import { MasterAccessService } from '../../platform-updates/services/master-access.service';
import { ManifestMasterService } from '../../platform-updates/services/manifest-master.service';
import { AccessModule } from '../access.module';
import { SSHKeyEntity } from '../entities/ssh-key.entity';
import { ProvidersModule } from '../../providers/providers.module';
import { CaRotationController } from './ca-rotation.controller';
import { CaRotationService } from './ca-rotation.service';
import { BootstrapRevokeService } from './bootstrap-revoke.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ClusterEntity,
      InfrastructureOperationEntity,
      SSHKeyEntity,
    ]),
    SharedInfrastructureModule,
    EncryptionModule,
    AccessModule,
    forwardRef(() => ProvidersModule),
  ],
  controllers: [CaRotationController],
  providers: [
    CaRotationService,
    BootstrapRevokeService,
    MasterAccessService,
    ManifestMasterService,
  ],
})
export class CaRotationModule {}
