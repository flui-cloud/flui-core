import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { InfrastructureOperationEntity } from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { PrometheusQueryService } from '../observability/services/prometheus-query.service';
import { NodeMaintenanceService } from './node-maintenance.service';
import { NodeMaintenanceController } from './node-maintenance.controller';
import { ServerIsolationService } from './server-isolation.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([ClusterEntity, InfrastructureOperationEntity]),
    SharedInfrastructureModule,
    EncryptionModule,
  ],
  controllers: [NodeMaintenanceController],
  providers: [
    NodeMaintenanceService,
    ServerIsolationService,
    PrometheusQueryService,
  ],
  exports: [NodeMaintenanceService, ServerIsolationService],
})
export class NodeMaintenanceModule {}
