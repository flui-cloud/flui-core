import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClusterEntity } from '../clusters/entities/cluster.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationsModule } from '../../applications/applications.module';
import { DeferredActionEntity } from './deferred-action.entity';
import { NodeMaintenanceModule } from '../../node-maintenance/node-maintenance.module';
import { MaintenanceService } from './maintenance.service';
import { MaintenanceNoticeService } from './maintenance-notice.service';
import {
  AppMaintenanceController,
  ClusterMaintenanceController,
  MaintenanceNoticeController,
} from './maintenance.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ClusterEntity,
      ApplicationEntity,
      DeferredActionEntity,
    ]),
    forwardRef(() => ApplicationsModule),
    NodeMaintenanceModule,
  ],
  controllers: [
    ClusterMaintenanceController,
    AppMaintenanceController,
    MaintenanceNoticeController,
  ],
  providers: [MaintenanceService, MaintenanceNoticeService],
  exports: [MaintenanceService],
})
export class MaintenanceModule {}
