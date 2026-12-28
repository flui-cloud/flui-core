import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ActionCycleEvents } from '../../action-cycle/commands/action-cycle.events';
import { ActionProposalEntity } from '../../action-cycle/entities/action-proposal.entity';
import { AgentCommandEntity } from '../../action-cycle/entities/agent-command.entity';
import { InboxService } from '../inbox.service';
import { requestNote } from './request.note';

/** Requests whose item is missing, or is behind what their own rows say. */
const BEHIND = `
  SELECT p."id"
    FROM "action_proposals" p
    JOIN "users" u ON u."id"::text = p."ownerUserId"
    LEFT JOIN "agent_commands" c ON c."proposalId" = p."id"
    LEFT JOIN "inbox_items" i
      ON i."topicKey" = 'request:' || p."id"::text AND i."recipientUserId" = u."id"
   WHERE (GREATEST(p."updatedAt", c."updatedAt") > $1
          OR (p."status" = 'PENDING' AND p."expiresAt" > now()))
     AND (i."id" IS NULL
          OR i."round" < COALESCE(p."expiresAt", p."createdAt")
          OR i."stage" < CASE
               WHEN c."status" IN ('AUTHORIZED', 'RUNNING', 'OBSERVING') THEN 1
               WHEN c."status" = 'UNCERTAIN' THEN 2
               WHEN c."status" IS NOT NULL THEN 3
               WHEN p."status" = 'PENDING' THEN 0
               ELSE 3 END)
   ORDER BY p."updatedAt" DESC
   LIMIT 200
`;

const LOOKS_BACK_MS = 24 * 60 * 60_000;

/**
 * Keeps one item per request, for the person it was addressed to. An event is
 * only a reason to read the request again; the sweep reads whatever no event
 * told, after a crash or a lost message.
 */
@Injectable()
export class InboxRequestsSource implements OnModuleInit {
  private readonly logger = new Logger(InboxRequestsSource.name);
  private sweeping = false;

  constructor(
    @InjectRepository(ActionProposalEntity)
    private readonly proposals: Repository<ActionProposalEntity>,
    @InjectRepository(AgentCommandEntity)
    private readonly commands: Repository<AgentCommandEntity>,
    private readonly events: ActionCycleEvents,
    private readonly inbox: InboxService,
  ) {}

  onModuleInit(): void {
    this.events.on(({ proposal }) => this.refresh(proposal.id));
  }

  async refresh(proposalId: string): Promise<void> {
    const proposal = await this.proposals.findOne({
      where: { id: proposalId },
    });
    if (!proposal) return;
    const command = await this.commands.findOne({ where: { proposalId } });
    await this.inbox.put(requestNote(proposal, command));
  }

  @Cron(CronExpression.EVERY_10_SECONDS)
  async sweep(now: Date = new Date()): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    try {
      const behind: Array<{ id: string }> = await this.proposals.query(BEHIND, [
        new Date(now.getTime() - LOOKS_BACK_MS),
      ]);
      for (const { id } of behind) await this.refresh(id);
      return behind.length;
    } catch (error) {
      this.logger.warn(
        `[inbox] requests not swept: ${(error as Error).message}`,
      );
      return 0;
    } finally {
      this.sweeping = false;
    }
  }
}
