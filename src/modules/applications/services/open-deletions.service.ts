import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ApplicationsRepository } from '../repositories/applications.repository';
import { describeError } from '../../shared/utils/error.util';
import { ApplicationDeployService } from './application-deploy.service';

/** Takes up again the deletions that no job carries: a server that did not answer, a restart half way. */
@Injectable()
export class OpenDeletionsService {
  private readonly logger = new Logger(OpenDeletionsService.name);

  constructor(
    private readonly applications: ApplicationsRepository,
    private readonly deployService: ApplicationDeployService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async resumeAll(): Promise<void> {
    for (const app of await this.applications.findBeingDeleted()) {
      try {
        await this.deployService.resumeDeletion(app, undefined, {
          periodic: true,
        });
      } catch (err) {
        this.logger.warn(
          `[DELETE] deletion of ${app.id} not taken up: ${describeError(err)}`,
        );
      }
    }
  }
}
