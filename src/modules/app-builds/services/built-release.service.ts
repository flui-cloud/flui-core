import { InjectQueue } from '@nestjs/bull';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Queue } from 'bull';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  AppEventActorType,
  AppEventType,
} from '../../applications/enums/app-event-type.enum';
import { AppRevisionsRepository } from '../../applications/repositories/app-revisions.repository';
import {
  ApplicationDeployService,
  ReleaseOvertakenError,
} from '../../applications/services/application-deploy.service';
import { formatUtcMoment } from '../../backups/utils/backup-cron.util';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { triesAgainAt } from '../../stacks/release-hold';

export const RELEASE_HELD_BUILD = 'release-held-build';

export interface HeldBuild {
  applicationId: string;
  imageRef: string;
  /** Of the releases asked for when it was held back: any other since is a newer choice. */
  generation: number;
  heldAt: number;
  buildId: string;
}

/** Releases what Flui built itself, which nobody asks for again when it is refused. */
@Injectable()
export class BuiltReleaseService {
  private readonly logger = new Logger(BuiltReleaseService.name);

  constructor(
    private readonly deploys: ApplicationDeployService,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    private readonly revisions: AppRevisionsRepository,
    @InjectQueue('app-build') private readonly queue: Queue,
  ) {}

  /** The release, or null when it comes later: the application is stopped while its data is copied. */
  async release(
    { id, userId }: Pick<ApplicationEntity, 'id' | 'userId'>,
    imageRef: string,
    buildId: string,
  ): Promise<{ id: string } | null> {
    try {
      return await this.deploys.triggerDeployWithImage(id, imageRef, userId, {
        origin: 'ci',
      });
    } catch (error) {
      const at = triesAgainAt(error);
      if (!at) throw error;
      const app = await this.applications.findOne({ where: { id } });
      const held: HeldBuild = {
        applicationId: id,
        imageRef,
        generation: app?.desiredImageGeneration ?? 0,
        heldAt: Date.now(),
        buildId,
      };
      await this.queue.add(RELEASE_HELD_BUILD, held, {
        // One of its own: adding one that is there does nothing, and one that runs cannot be removed.
        jobId: `${RELEASE_HELD_BUILD}-${buildId}`,
        delay: Math.max(at.getTime() - Date.now(), 0),
        attempts: 20,
        backoff: { type: 'fixed', delay: 5 * 60_000 },
        removeOnComplete: true,
        removeOnFail: true,
      });
      await this.note(
        held,
        `The new build is ready, and its release waits: the application is stopped while its data is copied. Flui releases it from ${formatUtcMoment(at)} on.`,
      );
      return null;
    }
  }

  /** Throws while it cannot be released, and the queue comes back to it. */
  async releaseHeld(held: HeldBuild, isLastTry: boolean): Promise<void> {
    const app = await this.applications.findOne({
      where: { id: held.applicationId },
    });
    if (!app || (await this.isNewerHeld(held))) return;
    try {
      await this.deploys.triggerDeployWithImage(
        app.id,
        held.imageRef,
        app.userId,
        { origin: 'ci', expectedGeneration: held.generation },
      );
    } catch (error) {
      if (error instanceof ReleaseOvertakenError) {
        return this.note(
          held,
          'The application was released since, so the build that waited is not released after it.',
        );
      }
      if (isLastTry) await this.tellNotReleased(app, held, error.message);
      throw error;
    }
  }

  /** Only the last one built is worth releasing. */
  private async isNewerHeld(held: HeldBuild): Promise<boolean> {
    const jobs = await this.queue.getJobs(['delayed', 'waiting', 'active']);
    return jobs.some(
      (job) =>
        job?.name === RELEASE_HELD_BUILD &&
        job.data.applicationId === held.applicationId &&
        job.data.heldAt > held.heldAt,
    );
  }

  /** As any release that failed is: nobody waits for this one to say so. */
  private async tellNotReleased(
    { id, name, clusterId, userId }: ApplicationEntity,
    held: HeldBuild,
    why: string,
  ): Promise<void> {
    const errorMessage = `The new build was not released, and the application goes on with the version it ran before: ${why.replace(/\.?$/, '.')} Deploy this build again to release it.`;
    try {
      await this.operations.save(
        this.operations.create({
          operationType: OperationType.DEPLOY_APPLICATION,
          status: OperationStatus.FAILED,
          resourceType: 'application',
          resourceName: name,
          resourceId: id,
          userId,
          totalSteps: 0,
          currentStepIndex: 0,
          errorMessage,
          completedAt: new Date(),
          metadata: {
            applicationId: id,
            applicationName: name,
            clusterId,
            imageRef: held.imageRef,
            buildId: held.buildId,
            origin: 'ci',
          },
        }),
      );
    } catch (error) {
      this.logger.error(
        `Build ${held.buildId} was not released, and it could not be said: ${error.message}`,
      );
    }
    await this.note(held, errorMessage);
  }

  private async note(
    { applicationId, imageRef, buildId }: HeldBuild,
    reason: string,
  ): Promise<void> {
    this.logger.log(`Build ${buildId}: ${reason}`);
    await this.revisions
      .createAuditEvent({
        applicationId,
        eventType: AppEventType.MAINTENANCE,
        actor: { type: AppEventActorType.SYSTEM },
        changeMetadata: { reason, imageRef, buildId },
      })
      .catch((error: Error) =>
        this.logger.warn(`Not noted in its history: ${error.message}`),
      );
  }
}
