import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BackupJobEntity } from '../backups/entities/backup-job.entity';
import { BackupPolicyEntity } from '../backups/entities/backup-policy.entity';
import { RestoreJobEntity } from '../backups/entities/restore-job.entity';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { InfrastructureOperationEntity } from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { NameServersModule } from '../name-servers/name-servers.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { PlatformDatabasesController } from './platform-databases.controller';
import { PlatformDatabasesService } from './platform-databases.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ClusterEntity,
      InfrastructureOperationEntity,
      BackupPolicyEntity,
      BackupJobEntity,
      RestoreJobEntity,
    ]),
    SharedInfrastructureModule,
    EncryptionModule,
    NameServersModule,
  ],
  controllers: [PlatformDatabasesController],
  providers: [PlatformDatabasesService],
})
export class PlatformDatabasesModule {}
