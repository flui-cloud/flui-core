import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { SharedInfrastructureModule } from '../../infrastructure/shared/shared-infrastructure.module';
import { EncryptionModule } from '../../shared/encryption/encryption.module';
import { ManifestMasterService } from '../services/manifest-master.service';
import { MasterAccessService } from '../services/master-access.service';
import { DashboardConfigService } from './dashboard-config.service';
import { PlatformAddressService } from './platform-address.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([ClusterEntity]),
    SharedInfrastructureModule,
    EncryptionModule,
  ],
  providers: [
    DashboardConfigService,
    PlatformAddressService,
    ManifestMasterService,
    MasterAccessService,
  ],
  exports: [DashboardConfigService, PlatformAddressService],
})
export class DashboardConfigModule {}
