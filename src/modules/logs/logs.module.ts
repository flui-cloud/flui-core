import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApplicationsModule } from '../applications/applications.module';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { IamModule } from '../iam/iam.module';
import { ClusterNodeEntity } from '../infrastructure/clusters/entities/cluster-node.entity';
import { ObservabilityModule } from '../observability/observability.module';
import { AlertEventEntity } from '../observability/entities/alert-event.entity';
import { AppRevisionEntity } from '../applications/entities/app-revision.entity';
import { ProblemsModule } from '../problems/problems.module';
import { LogEventsService } from './log-events.service';
import { LogReachService } from './log-reach.service';
import { LogsController } from './logs.controller';
import { SignInsService } from './sign-ins.service';
import { LogsService } from './logs.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ApplicationEntity,
      AppRevisionEntity,
      AlertEventEntity,
      ClusterNodeEntity,
    ]),
    ApplicationsModule,
    IamModule,
    ObservabilityModule,
    ProblemsModule,
  ],
  controllers: [LogsController],
  providers: [LogEventsService, LogReachService, LogsService, SignInsService],
})
export class LogsModule {}
