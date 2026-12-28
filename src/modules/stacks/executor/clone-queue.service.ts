import { InjectQueue } from '@nestjs/bull';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Queue } from 'bull';
import { StackCloningRepository } from '../repositories/stack-cloning.repository';
import { CloneAttemptsService } from './clone-attempts.service';

export const STACK_CLONES_QUEUE = 'stack-clones';
export const ADVANCE_CLONE_JOB = 'advance';

export interface AdvanceCloneJob {
  stackId: string;
}

/** Every look falls on one of these, so two asked for the same moment are one. */
const SLOT_MS = 10_000;

/** Asks for passes over a permanent copy. Once a minute it finds those whose job was lost. */
@Injectable()
export class CloneQueue {
  private readonly logger = new Logger(CloneQueue.name);

  constructor(
    @InjectQueue(STACK_CLONES_QUEUE)
    private readonly queue: Queue<AdvanceCloneJob>,
    private readonly clones: StackCloningRepository,
    private readonly attempts: CloneAttemptsService,
  ) {}

  /** What is recorded is done even when nobody can be told now. */
  async wake(stackId: string): Promise<void> {
    await this.add(stackId).catch((error: Error) =>
      this.logger.warn(`Copy ${stackId} waits for a round: ${error.message}`),
    );
  }

  async in(stackId: string, ms: number, now = Date.now()): Promise<void> {
    const slot = Math.floor((now + ms) / SLOT_MS);
    await this.add(stackId, {
      jobId: `${stackId}:${slot}`,
      delay: Math.max(0, slot * SLOT_MS - now),
    });
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async round(): Promise<void> {
    try {
      for (const id of await this.clones.unattended()) {
        await this.in(id, SLOT_MS);
      }
      await this.attempts.settle();
    } catch (error) {
      this.logger.warn(`Permanent copies: ${(error as Error).message}`);
    }
  }

  private async add(
    stackId: string,
    when: { jobId?: string; delay?: number } = {},
  ): Promise<void> {
    await this.queue.add(
      ADVANCE_CLONE_JOB,
      { stackId },
      { ...when, attempts: 1, removeOnComplete: true, removeOnFail: true },
    );
  }
}
