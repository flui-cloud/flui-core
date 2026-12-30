import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { EgressModule } from '../infrastructure/egress/egress.module';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { ServerIsolationService } from '../node-maintenance/server-isolation.service';
import { PrometheusQueryService } from '../observability/services/prometheus-query.service';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { StackInstanceEntity } from './entities/stack-instance.entity';
import { StackInstancesRepository } from './repositories/stack-instances.repository';
import { InstanceSpaceService } from './services/instance-space.service';

/** Apart from StacksModule because the deploy of an application and its public address need it too. */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      StackInstanceEntity,
      ClusterEntity,
      ApplicationEntity,
    ]),
    EgressModule,
    SharedInfrastructureModule,
    EncryptionModule,
  ],
  providers: [
    StackInstancesRepository,
    InstanceSpaceService,
    ServerIsolationService,
    PrometheusQueryService,
  ],
  exports: [InstanceSpaceService, StackInstancesRepository],
})
export class InstanceSpaceModule {}
