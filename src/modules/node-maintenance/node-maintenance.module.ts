import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { PrometheusQueryService } from '../observability/services/prometheus-query.service';
import { NodeMaintenanceService } from './node-maintenance.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([ClusterEntity]),
    SharedInfrastructureModule,
    EncryptionModule,
  ],
  providers: [NodeMaintenanceService, PrometheusQueryService],
  exports: [NodeMaintenanceService],
})
export class NodeMaintenanceModule {}
