import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { ProvidersModule } from '../providers/providers.module';
import { SshAccessController } from './ssh-access.controller';
import { SshAccessService } from './ssh-access.service';

@Module({
  imports: [TypeOrmModule.forFeature([ClusterEntity]), ProvidersModule],
  controllers: [SshAccessController],
  providers: [SshAccessService],
  exports: [SshAccessService],
})
export class SshAccessModule {}
