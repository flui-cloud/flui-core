import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, IsNull, Repository } from 'typeorm';
import { WithdrawRequestsService } from '../action-cycle/commands/withdraw-requests.service';
import { ApiKeyEntity } from '../auth/entities/api-key.entity';
import { OperatorRunEntity } from './entities/operator-run.entity';
import { OperatorEntity } from './entities/operator.entity';
import {
  RUN_REASON,
  RUN_STATUS,
  SUSPENDED_BY,
  SuspendedBy,
} from './operators.core';

/** The Operators whose owner is blocked, or whose key was taken back, and who are still at work. */
const UNFIT = `
  SELECT o."id", (u."blockedAt" IS NOT NULL) AS "blocked"
    FROM "agent_operators" o
    JOIN "users" u ON u."id" = o."ownerUserId"
    LEFT JOIN "api_keys" k ON k."id" = o."keyId"
   WHERE o."suspendedAt" IS NULL
     AND (u."blockedAt" IS NOT NULL OR k."id" IS NULL OR k."revoked")
`;

/** Stops an Operator: its key opens nothing, nothing queued starts, nothing it asked for waits. */
@Injectable()
export class OperatorControlService {
  private readonly logger = new Logger(OperatorControlService.name);

  constructor(
    @InjectRepository(OperatorEntity)
    private readonly operators: Repository<OperatorEntity>,
    private readonly requests: WithdrawRequestsService,
    private readonly db: DataSource,
  ) {}

  async suspend(
    operator: OperatorEntity,
    reason: SuspendedBy,
  ): Promise<{ cancelled: number; withdrawn: number }> {
    const now = new Date();
    const cancelled = await this.db.transaction(async (m) => {
      await m.update(
        OperatorEntity,
        { id: operator.id, suspendedAt: IsNull() },
        { suspendedAt: now, suspendedReason: reason },
      );
      await m.update(ApiKeyEntity, { id: operator.keyId }, { pausedAt: now });
      const { affected } = await m.update(
        OperatorRunEntity,
        { operatorId: operator.id, status: RUN_STATUS.QUEUED },
        {
          status: RUN_STATUS.CANCELLED,
          reason: RUN_REASON.SUSPENDED,
          finishedAt: now,
        },
      );
      return affected ?? 0;
    });
    const withdrawn = await this.requests.withdraw(
      operator.ownerUserId,
      operator.keyId,
    );
    return { cancelled, withdrawn };
  }

  async resume(operator: OperatorEntity): Promise<void> {
    await this.db.transaction(async (m) => {
      await m.update(
        OperatorRunEntity,
        { operatorId: operator.id, status: RUN_STATUS.QUEUED },
        {
          status: RUN_STATUS.CANCELLED,
          reason: RUN_REASON.SUSPENDED,
          finishedAt: new Date(),
        },
      );
      await m.update(ApiKeyEntity, { id: operator.keyId }, { pausedAt: null });
      await m.update(
        OperatorEntity,
        { id: operator.id },
        {
          suspendedAt: null,
          suspendedReason: null,
          activeSince: () => 'now()',
        },
      );
    });
  }

  /** Nobody takes over for an owner who may no longer act: the Operator stops with them. */
  async suspendUnfit(): Promise<number> {
    const unfit: Array<{ id: string; blocked: boolean }> =
      await this.operators.query(UNFIT);
    for (const { id, blocked } of unfit) {
      const operator = await this.operators.findOne({ where: { id } });
      if (!operator) continue;
      const reason = blocked
        ? SUSPENDED_BY.OWNER_BLOCKED
        : SUSPENDED_BY.KEY_REVOKED;
      await this.suspend(operator, reason);
      this.logger.log(`Operator ${id} suspended: ${reason}`);
    }
    return unfit.length;
  }
}
