import { Injectable, OnModuleInit } from '@nestjs/common';
import { AuditService } from '../../audit/audit.service';
import type { AuditOutcome } from '../../audit/entities/audit-event.entity';
import type { AgentCommandEntity } from '../entities/agent-command.entity';
import { ActionCycleEvents } from './action-cycle.events';
import { CommandCatalogService } from './command-catalog.service';
import { isTerminal } from './command.core';

/**
 * A command runs without an HTTP request of its own, so the audit written for
 * every request does not see it.
 */
@Injectable()
export class CommandAuditListener implements OnModuleInit {
  constructor(
    private readonly events: ActionCycleEvents,
    private readonly audit: AuditService,
    private readonly catalog: CommandCatalogService,
  ) {}

  onModuleInit(): void {
    this.events.on(({ what, proposal, command }) => {
      if (what !== 'command' || !command || !ended(command)) return;
      return this.audit.record({
        userId: command.ownerUserId,
        actorKind: proposal.requester?.kind ?? 'agent',
        actorKeyId: command.keyId,
        action: command.action,
        ...this.catalog.auditOf(command.action),
        target: {
          ...(proposal.target
            ? { [proposal.target.type]: proposal.target.id }
            : {}),
          request: proposal.id,
          command: command.id,
          result: command.reason
            ? `${command.status.toLowerCase()}: ${command.reason}`
            : command.status.toLowerCase(),
        },
        outcome: outcomeOf(command),
      });
    });
  }
}

function ended(command: AgentCommandEntity): boolean {
  return isTerminal(command.status) || command.status === 'UNCERTAIN';
}

function outcomeOf(command: AgentCommandEntity): AuditOutcome {
  if (command.status === 'SUCCEEDED') return 'ok';
  return command.status === 'BLOCKED' ? 'refused' : 'failed';
}
