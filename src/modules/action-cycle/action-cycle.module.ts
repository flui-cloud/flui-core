import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ActionCycleController } from './action-cycle.controller';
import { ActionCycleService } from './action-cycle.service';
import { ActionSubjectNames } from './action-subject-names';
import { StackStateReader } from './stack-state.reader';
import { StackCopyReader } from '../stacks/services/stack-copy-reader.service';
import { ActionProposalEntity } from './entities/action-proposal.entity';
import { AgentConcessionEntity } from './entities/agent-concession.entity';
import { AgentCommandEntity } from './entities/agent-command.entity';
import { ApiKeyEntity } from '../auth/entities/api-key.entity';
import { UserEntity } from '../auth/entities/user.entity';
import { AuditModule } from '../audit/audit.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { ActionCycleEvents } from './commands/action-cycle.events';
import { CommandAuditListener } from './commands/command-audit.listener';
import { CommandCatalogService } from './commands/command-catalog.service';
import { CommandExecutorService } from './commands/command-executor.service';
import { CommandObserverService } from './commands/command-observer.service';
import { CommandPrincipalService } from './commands/command-principal.service';
import { CommandSealerService } from './commands/command-sealer.service';
import { OutcomeWatchesService } from './commands/outcome-watches.service';
import { WithdrawRequestsService } from './commands/withdraw-requests.service';
import { CommandTargetService } from './commands/command-target.service';
import { InfrastructureOperationEntity } from '../infrastructure/servers/entities/infrastructure-operations.entity';

/**
 * The cycle's own module, holding an entity of the operations domain but none
 * of its services: the join it needs is a column, and importing the
 * infrastructure module to read one would tie the global guard chain to the
 * largest module in the product.
 *
 * `ActionCycleService` is exported because the guard is registered as an
 * `APP_GUARD` in `AppModule`, and a global guard resolves its dependencies from
 * there — the same arrangement `POLICY_ENGINE` already has with the two IAM
 * guards.
 */
@Module({
  imports: [
    DiscoveryModule,
    AuditModule,
    EncryptionModule,
    TypeOrmModule.forFeature([
      ActionProposalEntity,
      AgentConcessionEntity,
      AgentCommandEntity,
      InfrastructureOperationEntity,
      UserEntity,
      ApiKeyEntity,
    ]),
  ],
  controllers: [ActionCycleController],
  providers: [
    ActionCycleService,
    ActionSubjectNames,
    StackStateReader,
    StackCopyReader,
    ActionCycleEvents,
    CommandAuditListener,
    CommandCatalogService,
    CommandExecutorService,
    CommandObserverService,
    CommandPrincipalService,
    CommandSealerService,
    CommandTargetService,
    OutcomeWatchesService,
    WithdrawRequestsService,
  ],
  exports: [
    ActionCycleService,
    ActionCycleEvents,
    CommandCatalogService,
    CommandPrincipalService,
    WithdrawRequestsService,
  ],
})
export class ActionCycleModule {}
