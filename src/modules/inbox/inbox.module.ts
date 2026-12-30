import { Module, OnModuleInit } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ActionCycleModule } from '../action-cycle/action-cycle.module';
import { ActionProposalEntity } from '../action-cycle/entities/action-proposal.entity';
import { AgentCommandEntity } from '../action-cycle/entities/agent-command.entity';
import { ApplicationsModule } from '../applications/applications.module';
import { ScheduledJobEntity } from '../applications/entities/scheduled-job.entity';
import { UserEventsModule } from '../auth/gateway/user-events.module';
import { InfrastructureOperationEntity } from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { InboxItemEntity } from './entities/inbox-item.entity';
import { InboxBellService } from './inbox-bell.service';
import { InboxReachService } from './inbox-reach.service';
import { InboxController } from './inbox.controller';
import { InboxService } from './inbox.service';
import { InboxJobsSource } from './sources/inbox-jobs.source';
import { InboxRequestsSource } from './sources/inbox-requests.source';
import { InboxWorkSource } from './sources/inbox-work.source';

@Module({
  imports: [
    ActionCycleModule,
    ApplicationsModule,
    UserEventsModule,
    TypeOrmModule.forFeature([
      InboxItemEntity,
      ActionProposalEntity,
      AgentCommandEntity,
      InfrastructureOperationEntity,
      ScheduledJobEntity,
    ]),
  ],
  controllers: [InboxController],
  providers: [
    InboxService,
    InboxReachService,
    InboxBellService,
    InboxRequestsSource,
    InboxWorkSource,
    InboxJobsSource,
  ],
  exports: [InboxService],
})
export class InboxModule implements OnModuleInit {
  constructor(
    private readonly bell: InboxBellService,
    private readonly inbox: InboxService,
  ) {}

  onModuleInit(): void {
    this.bell.connect(
      (note) => this.inbox.put(note),
      (topicKey) => this.inbox.holdersOf(topicKey),
    );
  }
}
