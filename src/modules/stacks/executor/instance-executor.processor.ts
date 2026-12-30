import { Process, Processor } from '@nestjs/bull';
import { Job } from 'bull';
import { InstanceExecutorService } from './instance-executor.service';
import {
  ADVANCE_JOB,
  AdvanceInstanceJob,
  InstanceQueue,
  STACK_INSTANCES_QUEUE,
} from './instance-queue.service';

@Processor(STACK_INSTANCES_QUEUE)
export class InstanceExecutorProcessor {
  constructor(
    private readonly executor: InstanceExecutorService,
    private readonly queue: InstanceQueue,
  ) {}

  @Process({ name: ADVANCE_JOB, concurrency: 5 })
  async advance({ data }: Job<AdvanceInstanceJob>): Promise<void> {
    const { againInMs } = await this.executor.advance(data.instanceId);
    if (againInMs === 0) await this.queue.now(data.instanceId);
    else if (againInMs) await this.queue.in(data.instanceId, againInMs);
  }
}
