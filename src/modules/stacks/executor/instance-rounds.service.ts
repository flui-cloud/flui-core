import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { InstanceWorkRepository } from '../repositories/instance-work.repository';
import { PreviewLeavingService } from '../last-backup/preview-leaving.service';
import { InstanceDiskService } from '../services/instance-disk.service';
import { InstanceAttemptsService } from './instance-attempts.service';
import { InstanceEndingService } from './instance-ending.service';
import { INSTANCE_REMOVAL_PORT, InstanceRemovalPort } from './instance-ports';
import { InstanceQueue } from './instance-queue.service';

const SOON_MS = 10_000;
const DISK_EVERY_MS = 10 * 60_000;

/**
 * Once a minute, whatever nobody asks for: instances that reached their end,
 * work whose job was lost, removals to look at again. It only asks for passes;
 * two of them on the same instance do its work once.
 */
@Injectable()
export class InstanceRoundsService {
  private readonly logger = new Logger(InstanceRoundsService.name);
  private readonly disksAt = new Map<string, number>();
  private going = false;

  constructor(
    private readonly work: InstanceWorkRepository,
    private readonly leaving: PreviewLeavingService,
    private readonly queue: InstanceQueue,
    private readonly disk: InstanceDiskService,
    private readonly ending: InstanceEndingService,
    private readonly attempts: InstanceAttemptsService,
    @Optional()
    @Inject(INSTANCE_REMOVAL_PORT)
    private readonly removal?: InstanceRemovalPort,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async run(): Promise<void> {
    if (this.going) return;
    this.going = true;
    try {
      await this.part('expired', () => this.endExpired());
      await this.part('unfinished', () => this.resume());
      await this.part('finished', () => this.closeAttempts());
      await this.part('leaving', () => this.goOnRemoving());
      await this.part('notices', async () => {
        const wanted = await this.work.wanted();
        await this.ending.tell(
          wanted,
          new Date(),
          await this.work.leavingEarlier(wanted),
        );
      });
      await this.part('disk limits', () => this.checkDisks());
    } finally {
      this.going = false;
    }
  }

  /** One part that fails keeps none of the others from being done. */
  private async part(what: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.warn(
        `Temporary instances, ${what}: ${(error as Error).message}`,
      );
    }
  }

  private async endExpired(): Promise<void> {
    for (const instance of await this.work.expired(new Date())) {
      const { id, expiresAt } = instance;
      await this.part(`end of ${id}`, async () => {
        const ifExpired = true;
        if (await this.leaving.leave(instance, expiresAt, { ifExpired })) {
          await this.queue.now(id);
        }
      });
    }
  }

  private async resume(): Promise<void> {
    for (const { id } of await this.work.unattended(new Date())) {
      await this.queue.in(id, SOON_MS);
    }
  }

  private async closeAttempts(): Promise<void> {
    const open = await this.attempts.openOn();
    for (const instance of await this.work.settledOf(open)) {
      await this.attempts.settle(instance);
    }
  }

  private async goOnRemoving(): Promise<void> {
    for (const id of (await this.removal?.due()) ?? []) {
      await this.queue.in(id, SOON_MS);
    }
  }

  private async checkDisks(): Promise<void> {
    const held = (await this.work.wanted()).filter(
      (i) => i.ceiling?.diskMustHold && i.state === StackInstanceState.READY,
    );
    const now = Date.now();
    for (const clusterId of new Set(held.map((i) => i.clusterId))) {
      if (now - (this.disksAt.get(clusterId) ?? 0) < DISK_EVERY_MS) continue;
      this.disksAt.set(clusterId, now);
      const limits = await this.disk.check(clusterId);
      for (const { id, lastError } of held) {
        if (!limits.has(id)) continue;
        const why = limits.get(id);
        const note = why ? `Its disk limit is not in force: ${why}.` : null;
        if (note !== lastError) await this.work.noteOnReady(id, note);
      }
    }
  }
}
