import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { SecurityInventoryController } from './security-inventory.controller';
import { SecurityInventoryService } from './security-inventory.service';
import { VulnerabilityFeedService } from './vulnerability-feed.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([ClusterEntity]),
    SharedInfrastructureModule,
    EncryptionModule,
  ],
  controllers: [SecurityInventoryController],
  providers: [SecurityInventoryService, VulnerabilityFeedService],
  exports: [SecurityInventoryService],
})
export class SecurityModule {}
