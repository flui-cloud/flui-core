import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApplicationServiceEntity } from '../attached-services/entities/application-service.entity';
import { CatalogModule } from '../catalog/catalog.module';
import { CatalogInstallEntity } from '../catalog/entities/catalog-install.entity';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { InfrastructureOperationEntity } from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { ProjectEntity } from '../projects/entities/project.entity';
import { SandboxTenantEntity } from '../sandbox/entities/sandbox-tenant.entity';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { LeftoversController } from './leftovers.controller';
import { LeftoversService } from './leftovers.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ClusterEntity,
      ApplicationEntity,
      ProjectEntity,
      CatalogInstallEntity,
      ApplicationServiceEntity,
      SandboxTenantEntity,
      InfrastructureOperationEntity,
    ]),
    SharedInfrastructureModule,
    EncryptionModule,
    CatalogModule,
  ],
  controllers: [LeftoversController],
  providers: [LeftoversService],
  exports: [LeftoversService],
})
export class LeftoversModule {}
