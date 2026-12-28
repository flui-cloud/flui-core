import { Injectable, Logger } from '@nestjs/common';
import type { ActionProposalEntity } from '../entities/action-proposal.entity';
import type { AgentCommandEntity } from '../entities/agent-command.entity';

export interface ActionCycleChange {
  what: 'raised' | 'decided' | 'command';
  proposal: ActionProposalEntity;
  command?: AgentCommandEntity;
}

type Listener = (change: ActionCycleChange) => unknown;

/**
 * Tells the rest of Flui that a request or its command changed. A listener
 * that fails is logged and nothing more: the row is already written, and it is
 * the row that counts.
 */
@Injectable()
export class ActionCycleEvents {
  private readonly logger = new Logger(ActionCycleEvents.name);
  private readonly listeners = new Set<Listener>();

  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(change: ActionCycleChange): void {
    for (const listener of this.listeners) {
      void Promise.resolve()
        .then(() => listener(change))
        .catch((error) =>
          this.logger.warn(
            `A listener failed on request ${change.proposal.id}: ${String(error)}`,
          ),
        );
    }
  }
}
