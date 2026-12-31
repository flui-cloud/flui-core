import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { IamModule } from '../iam/iam.module';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { SharedInfrastructureModule } from '../infrastructure/shared/shared-infrastructure.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { NetworkSpeedTestController } from './controllers/network-speed-test.controller';
import { NetworkSpeedController } from './controllers/network-speed.controller';
import { NetworkLiveSessionEntity } from './entities/network-live-session.entity';
import { NetworkSampleEntity } from './entities/network-sample.entity';
import { NetworkSpeedTestEntity } from './entities/network-speed-test.entity';
import { NetworkHistoryScheduler } from './schedulers/network-history.scheduler';
import { LiveLogService } from './services/live-log.service';
import { NetworkHistoryService } from './services/network-history.service';
import { NetworkLiveService } from './services/network-live.service';
import { NetworkPlacesService } from './services/network-places.service';
import { NetworkProbeService } from './services/network-probe.service';
import { SpeedRunService } from './services/speed-run.service';
import { SpeedTestService } from './services/speed-test.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ClusterEntity,
      NetworkLiveSessionEntity,
      NetworkSampleEntity,
      NetworkSpeedTestEntity,
    ]),
    SharedInfrastructureModule,
    EncryptionModule,
    IamModule,
  ],
  controllers: [NetworkSpeedController, NetworkSpeedTestController],
  providers: [
    NetworkPlacesService,
    LiveLogService,
    NetworkProbeService,
    NetworkLiveService,
    NetworkHistoryService,
    NetworkHistoryScheduler,
    SpeedRunService,
    SpeedTestService,
  ],
})
export class NetworkSpeedModule {}
