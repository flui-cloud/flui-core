import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { StackInstanceState } from '../core/stack-instance-state.core';
import type { RealDataRequest } from '../data/real/real-data.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';

const TYPES = [
  OperationType.CREATE_STACK_INSTANCE,
  OperationType.UPDATE_STACK_INSTANCE,
];
const OPEN = [OperationStatus.PENDING, OperationStatus.IN_PROGRESS];

/** What is told while an instance is being made ready. Never a value of the stack. */
export interface AttemptFacts {
  generation: number;
  clusterId: string;
  waitingFor?: string[];
  /** The last thing that went wrong and may pass, and since when nothing worked. */
  trouble?: string | null;
  troubleSince?: string | null;
  /** Who asked for data of the original this time, and what they confirmed. */
  realData?: RealDataRequest;
}

export type Attempt = InfrastructureOperationEntity & {
  metadata: AttemptFacts;
};

/**
 * One operation for each time an instance is brought to what is wanted of it:
 * the first is its creation, the others are updates or new tries. Whoever
 * holds the instance writes it.
 */
@Injectable()
export class InstanceAttemptsService {
  constructor(
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
  ) {}

  latest(instanceId: string): Promise<InfrastructureOperationEntity | null> {
    return this.operations.findOne({
      where: { resourceId: instanceId, operationType: In(TYPES) },
      order: { createdAt: 'DESC' },
    });
  }

  /** The one for this generation, whichever run began it. Earlier ones still open are closed. */
  async open(
    { id, code, clusterId, requestedBy, realData }: StackInstanceEntity,
    generation: number,
  ): Promise<Attempt> {
    const known = await this.operations.find({
      where: { resourceId: id, operationType: In(TYPES) },
      order: { createdAt: 'ASC' },
    });
    const own = known.find(
      (op) => (op.metadata as AttemptFacts)?.generation === generation,
    );
    await this.leave(known.filter((op) => op !== own));
    if (own) return own as Attempt;
    const made = known.some((op) => op.status === OperationStatus.COMPLETED);
    const facts: AttemptFacts = {
      generation,
      clusterId,
      ...(realData?.generation === generation ? { realData } : {}),
    };
    return (await this.operations.save(
      this.operations.create({
        operationType: made
          ? OperationType.UPDATE_STACK_INSTANCE
          : OperationType.CREATE_STACK_INSTANCE,
        status: OperationStatus.IN_PROGRESS,
        resourceType: 'stack_instance',
        resourceId: id,
        resourceName: code,
        userId: requestedBy ?? undefined,
        startedAt: new Date(),
        progress: 0,
        metadata: facts as never,
      }),
    )) as Attempt;
  }

  async say(
    attempt: Attempt,
    progress: number,
    facts: Omit<AttemptFacts, 'generation' | 'clusterId'>,
  ): Promise<void> {
    attempt.metadata = { ...attempt.metadata, ...facts };
    attempt.progress = progress;
    await this.write(attempt, {
      progress,
      metadata: attempt.metadata as never,
    });
  }

  /** Since when nothing has worked, this time included. */
  async trouble(attempt: Attempt, message: string): Promise<Date> {
    const since = attempt.metadata.troubleSince ?? new Date().toISOString();
    await this.say(attempt, attempt.progress, {
      trouble: message.slice(0, 1000),
      troubleSince: since,
    });
    return new Date(since);
  }

  async close(attempt: Attempt, error?: string): Promise<void> {
    await this.write(attempt, {
      status: error ? OperationStatus.FAILED : OperationStatus.COMPLETED,
      completedAt: new Date(),
      ...(error ? { errorMessage: error } : { progress: 100 }),
    });
  }

  /** The instances an attempt is still open on. */
  async openOn(): Promise<string[]> {
    const open = await this.operations.find({
      where: { operationType: In(TYPES), status: In(OPEN) },
    });
    return [...new Set(open.map((op) => op.resourceId))];
  }

  /** The instance is where it was going, and its worker ended before it could say so here. */
  async settle({
    id,
    generation,
    state,
    lastError,
  }: StackInstanceEntity): Promise<void> {
    const attempt = (await this.latest(id)) as Attempt | null;
    if (!attempt || !OPEN.includes(attempt.status)) return;
    if (attempt.metadata.generation !== generation) return;
    await this.close(
      attempt,
      state === StackInstanceState.READY
        ? undefined
        : (lastError ?? 'It stopped before it was ready.'),
    );
  }

  /** Nobody waits for them any more: the instance is on its way out. */
  async closeAll(instanceId: string): Promise<void> {
    await this.leave(
      await this.operations.find({
        where: {
          resourceId: instanceId,
          operationType: In(TYPES),
          status: In(OPEN),
        },
      }),
    );
  }

  private async leave(attempts: InfrastructureOperationEntity[]) {
    for (const op of attempts) {
      if (!OPEN.includes(op.status)) continue;
      await this.write(op, {
        status: OperationStatus.CANCELLED,
        errorMessage: 'Something else was asked of this temporary instance.',
        completedAt: new Date(),
      });
    }
  }

  /** Only while it is open: how it ended stays as it was written. */
  private async write(
    { id }: InfrastructureOperationEntity,
    set: Partial<InfrastructureOperationEntity>,
  ): Promise<void> {
    await this.operations.update({ id, status: In(OPEN) }, set as never);
  }
}
