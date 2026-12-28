import { InjectQueue } from '@nestjs/bull';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bull';

export const STACK_INSTANCES_QUEUE = 'stack-instances';
export const ADVANCE_JOB = 'advance';

export interface AdvanceInstanceJob {
  instanceId: string;
}

/** Every look falls on one of these, so two asked for the same moment are one. */
const SLOT_MS = 10_000;

/** Asks for one pass over an instance. Losing a job loses nothing: the periodic round asks again. */
@Injectable()
export class InstanceQueue {
  constructor(
    @InjectQueue(STACK_INSTANCES_QUEUE)
    private readonly queue: Queue<AdvanceInstanceJob>,
  ) {}

  async now(instanceId: string): Promise<void> {
    await this.add(instanceId);
  }

  async in(instanceId: string, ms: number, now = Date.now()): Promise<void> {
    const slot = Math.floor((now + ms) / SLOT_MS);
    await this.add(instanceId, {
      jobId: `${instanceId}:${slot}`,
      delay: Math.max(0, slot * SLOT_MS - now),
    });
  }

  private async add(
    instanceId: string,
    when: { jobId?: string; delay?: number } = {},
  ): Promise<void> {
    await this.queue.add(
      ADVANCE_JOB,
      { instanceId },
      { ...when, attempts: 1, removeOnComplete: true, removeOnFail: true },
    );
  }
}
