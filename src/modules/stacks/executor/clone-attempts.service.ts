import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { isWorkedOn } from '../core/stack-cloning.core';
import { StackEntity } from '../entities/stack.entity';

type Ended = Partial<InfrastructureOperationEntity>;

const OPEN = [OperationStatus.PENDING, OperationStatus.IN_PROGRESS];

/** Closes the operations of permanent copies whose worker ended before it could. */
@Injectable()
export class CloneAttemptsService {
  constructor(
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    @InjectRepository(StackEntity)
    private readonly stacks: Repository<StackEntity>,
  ) {}

  async settle(): Promise<void> {
    const open = await this.operations.find({
      where: { operationType: OperationType.CLONE_STACK, status: In(OPEN) },
    });
    if (!open.length) return;
    const stacks = await this.stacks.find({
      where: { id: In(open.map((o) => o.resourceId)), deletedAt: IsNull() },
    });
    for (const operation of open) {
      const stack = stacks.find((s) => s.id === operation.resourceId);
      const ended = await this.howItEnded(operation, stack);
      if (!ended) continue;
      await this.operations.update({ id: operation.id, status: In(OPEN) }, {
        ...ended,
        completedAt: new Date(),
      } as never);
    }
  }

  /** Null while it is still going on. */
  private async howItEnded(
    { id, resourceId }: InfrastructureOperationEntity,
    stack: StackEntity | undefined,
  ): Promise<Ended | null> {
    const { cloning } = stack ?? {};
    if (!stack || cloning?.state === 'leaving') {
      return {
        status: OperationStatus.CANCELLED,
        errorMessage: 'The copy was given up.',
      };
    }
    if (cloning?.operationId === id && isWorkedOn(cloning)) return null;
    const last = await this.operations.findOne({
      where: { resourceId, operationType: OperationType.CLONE_STACK },
      order: { createdAt: 'DESC' },
    });
    if (!cloning && last?.id === id) {
      return { status: OperationStatus.COMPLETED, progress: 100 };
    }
    return {
      status: OperationStatus.FAILED,
      errorMessage:
        (cloning?.operationId === id && cloning.error) ||
        'It stopped before the copy was ready.',
    };
  }
}
