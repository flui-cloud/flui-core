import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AccessModule } from '../access/access.module';
import { ApplicationsModule } from '../applications/applications.module';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { CatalogModule } from '../catalog/catalog.module';
import { DatabaseConsoleModule } from '../database-console/database-console.module';
import { InferenceModule } from '../inference/inference.module';
import { ClusterNodeEntity } from '../infrastructure/clusters/entities/cluster-node.entity';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { ProjectsModule } from '../projects/projects.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { ClusterReach } from './cluster-reach.service';
import { ModelAccessController } from './model-access.controller';
import { ModelAccessEntity } from './model-access.entity';
import { ModelAccessService } from './model-access.service';
import { ModelGatewayEntity } from './model-gateway.entity';
import { ModelGatewayService } from './model-gateway.service';
import { ModelSourcesService } from './model-sources.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ModelAccessEntity,
      ModelGatewayEntity,
      ApplicationEntity,
      ClusterEntity,
      ClusterNodeEntity,
    ]),
    AccessModule,
    ApplicationsModule,
    CatalogModule,
    DatabaseConsoleModule,
    EncryptionModule,
    InferenceModule,
    ProjectsModule,
    SharedInfrastructureModule,
  ],
  controllers: [ModelAccessController],
  providers: [
    ClusterReach,
    ModelAccessService,
    ModelGatewayService,
    ModelSourcesService,
  ],
  exports: [ModelAccessService],
})
export class ModelAccessModule {}
