import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApplicationsModule } from '../applications/applications.module';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { AlertEventEntity } from '../observability/entities/alert-event.entity';
import { ObservabilityModule } from '../observability/observability.module';
import { CrashDiagnosisEntity } from '../scaling/entities/crash-diagnosis.entity';
import { ProblemsController } from './problems.controller';
import { ProblemsService } from './problems.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      CrashDiagnosisEntity,
      AlertEventEntity,
      ApplicationEntity,
      ClusterEntity,
    ]),
    ApplicationsModule,
    ObservabilityModule,
  ],
  controllers: [ProblemsController],
  providers: [ProblemsService],
  exports: [ProblemsService],
})
export class ProblemsModule {}
