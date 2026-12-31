import { Processor, Process } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import { Job } from 'bull';
import { refusedForGood } from '../utils/refused-server';
import {
  ServersService,
  CreateServerJobData,
  DeleteServerJobData,
} from '../services/servers.service';

@Processor('infrastructure')
export class InfrastructureQueueProcessor {
  private readonly logger = new Logger(InfrastructureQueueProcessor.name);

  constructor(private readonly serversService: ServersService) {}

  @Process('create-server')
  async handleCreateServer(job: Job<CreateServerJobData>): Promise<void> {
    this.logger.log(`Processing create server job: ${job.id}`);

    try {
      await job.progress(0);
      await this.serversService.processCreateServer(
        job.data,
        job.attemptsMade + 1 >= (job.opts.attempts ?? 1),
      );
      await job.progress(100);

      this.logger.log(`Create server job completed: ${job.id}`);
    } catch (error) {
      this.logger.error(
        `Create server job failed: ${job.id} — ${error.message}`,
      );
      if (refusedForGood(error)) {
        await job.discard();
      }
      throw error;
    }
  }

  @Process('delete-server')
  async handleDeleteServer(job: Job<DeleteServerJobData>): Promise<void> {
    this.logger.log(`Processing delete server job: ${job.id}`);

    try {
      await job.progress(0);
      await this.serversService.processDeleteServer(
        job.data,
        job.attemptsMade + 1 >= (job.opts.attempts ?? 1),
      );
      await job.progress(100);

      this.logger.log(`Delete server job completed: ${job.id}`);
    } catch (error) {
      this.logger.error(
        `Delete server job failed: ${job.id} — ${error.message}`,
      );
      throw error;
    }
  }
}
