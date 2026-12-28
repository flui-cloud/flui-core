import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PROPOSAL_STATUS } from '../action-cycle.core';
import { ActionProposalEntity } from '../entities/action-proposal.entity';
import { ActionCycleEvents } from './action-cycle.events';

/** Takes back what one credential is still waiting to be answered. */
@Injectable()
export class WithdrawRequestsService {
  constructor(
    @InjectRepository(ActionProposalEntity)
    private readonly proposals: Repository<ActionProposalEntity>,
    private readonly events: ActionCycleEvents,
  ) {}

  async withdraw(ownerUserId: string, keyId: string): Promise<number> {
    const waiting = await this.proposals.find({
      where: { ownerUserId, keyId, status: PROPOSAL_STATUS.PENDING },
    });
    let withdrawn = 0;
    for (const proposal of waiting) {
      const patch = {
        status: PROPOSAL_STATUS.EXPIRED,
        argumentsSealed: null,
      };
      const { affected } = await this.proposals.update(
        { id: proposal.id, status: PROPOSAL_STATUS.PENDING },
        patch,
      );
      if (!affected) continue;
      withdrawn += 1;
      this.events.emit({
        what: 'decided',
        proposal: Object.assign(proposal, patch),
      });
    }
    return withdrawn;
  }
}
