import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { DnsModule } from '../dns/dns.module';
import { BackupsModule } from '../backups/backups.module';
import { InstallationReleaseService } from './installation-release.service';
import { InstallationReleaseController } from './installation-release.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([ClusterEntity]),
    DnsModule,
    BackupsModule,
  ],
  controllers: [InstallationReleaseController],
  providers: [InstallationReleaseService],
})
export class InstallationReleaseModule {}
