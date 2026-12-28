import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ActionCycleModule } from '../action-cycle/action-cycle.module';
import { ActionProposalEntity } from '../action-cycle/entities/action-proposal.entity';
import { AgentCommandEntity } from '../action-cycle/entities/agent-command.entity';
import { ApplicationsModule } from '../applications/applications.module';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { AssistantModule } from '../assistant/assistant.module';
import { AuthModule } from '../auth/auth.module';
import { ApiKeyEntity } from '../auth/entities/api-key.entity';
import { InboxModule } from '../inbox/inbox.module';
import { InferenceModule } from '../inference/inference.module';
import { McpModule } from '../mcp/mcp.module';
import { ProjectEntity } from '../projects/entities/project.entity';
import { OperatorRunEntity } from './entities/operator-run.entity';
import { OperatorEntity } from './entities/operator.entity';
import { OperatorControlService } from './operator-control.service';
import { OperatorNewsService } from './operator-news.service';
import { OperatorQueueService } from './operator-queue.service';
import { OperatorRunnerService } from './operator-runner.service';
import { OperatorWatchService } from './operator-watch.service';
import { OperatorsController } from './operators.controller';
import { OperatorsService } from './operators.service';

@Module({
  imports: [
    ActionCycleModule,
    ApplicationsModule,
    AssistantModule,
    AuthModule,
    InboxModule,
    InferenceModule,
    McpModule,
    TypeOrmModule.forFeature([
      OperatorEntity,
      OperatorRunEntity,
      ActionProposalEntity,
      AgentCommandEntity,
      ApplicationEntity,
      ProjectEntity,
      ApiKeyEntity,
    ]),
  ],
  controllers: [OperatorsController],
  providers: [
    OperatorsService,
    OperatorControlService,
    OperatorNewsService,
    OperatorQueueService,
    OperatorRunnerService,
    OperatorWatchService,
  ],
})
export class OperatorsModule {}
