import { Process, Processor } from '@nestjs/bull';
import { Job } from 'bull';
import { CloneExecutorService } from './clone-executor.service';
import {
  ADVANCE_CLONE_JOB,
  AdvanceCloneJob,
  CloneQueue,
  STACK_CLONES_QUEUE,
} from './clone-queue.service';

@Processor(STACK_CLONES_QUEUE)
export class CloneExecutorProcessor {
  constructor(
    private readonly executor: CloneExecutorService,
    private readonly queue: CloneQueue,
  ) {}

  @Process({ name: ADVANCE_CLONE_JOB, concurrency: 3 })
  async advance({ data }: Job<AdvanceCloneJob>): Promise<void> {
    const againInMs = await this.executor.advance(data.stackId);
    if (againInMs !== null) await this.queue.in(data.stackId, againInMs);
  }
}
