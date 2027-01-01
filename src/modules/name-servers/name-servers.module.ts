import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { InfrastructureOperationEntity } from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { PrometheusQueryService } from '../observability/services/prometheus-query.service';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { ClusterNamesService } from './cluster-names.service';
import { HostScriptService } from './host-script.service';
import { NameServersChangeService } from './name-servers-change.service';
import { NameServersController } from './name-servers.controller';
import { NameServersService } from './name-servers.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([ClusterEntity, InfrastructureOperationEntity]),
    SharedInfrastructureModule,
    EncryptionModule,
  ],
  controllers: [NameServersController],
  providers: [
    NameServersService,
    NameServersChangeService,
    HostScriptService,
    ClusterNamesService,
    PrometheusQueryService,
  ],
})
export class NameServersModule {}
