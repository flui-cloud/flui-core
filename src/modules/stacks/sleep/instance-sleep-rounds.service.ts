import { HttpException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Repository } from 'typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import { InstanceQueue } from '../executor/instance-queue.service';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { StackInstanceAdmissionService } from '../services/stack-instance-admission.service';
import { fallsAsleepAt, runsWork } from './instance-sleep.core';
import { InstanceSleepRepository } from './instance-sleep.repository';
import { InstanceSleepService } from './instance-sleep.service';

const SOON_MS = 10_000;

/** Once a minute: puts to sleep what nobody visits, and goes on with what is not all stopped yet. */
@Injectable()
export class InstanceSleepRoundsService {
  private readonly logger = new Logger(InstanceSleepRoundsService.name);
  private going = false;

  constructor(
    private readonly sleeps: InstanceSleepRepository,
    private readonly sleep: InstanceSleepService,
    private readonly instances: StackInstancesRepository,
    private readonly admission: StackInstanceAdmissionService,
    private readonly queue: InstanceQueue,
    private readonly k8s: KubernetesService,
    private readonly encryption: EncryptionService,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async run(): Promise<void> {
    if (this.going) return;
    this.going = true;
    try {
      for (const { id } of await this.sleeps.notDown()) {
        await this.queue.in(id, SOON_MS);
      }
      await this.putUnusedToSleep(new Date());
    } catch (error) {
      this.logger.warn(
        `Temporary instances, sleep: ${(error as Error).message}`,
      );
    } finally {
      this.going = false;
    }
  }

  private async putUnusedToSleep(now: Date): Promise<void> {
    const hours = new Map<string, number | null>();
    for (const instance of await this.sleeps.ready()) {
      const { id, projectId } = instance;
      if (!hours.has(projectId)) {
        const limits = await this.admission.limitsOf(
          this.clusters.manager,
          projectId,
        );
        hours.set(projectId, limits.sleepAfterHours);
      }
      const isUnused = (seen: StackInstanceEntity) => {
        const at = fallsAsleepAt(seen, hours.get(projectId));
        return !!at && at <= now;
      };
      if (!isUnused(instance)) continue;
      try {
        if (await this.works(instance)) continue;
        // Somebody may have opened it while the others were looked at.
        const last = await this.instances.findById(id);
        if (last && isUnused(last)) await this.sleep.putToSleep(last, 'idle');
      } catch (error) {
        // Something is being done to it, so it is not unused.
        if (error instanceof HttpException) continue;
        this.logger.warn(
          `Instance ${id} not put to sleep: ${(error as Error).message}`,
        );
      }
    }
  }

  /** A scheduled job that runs now is no visit, and is not cut short either. */
  private async works({
    clusterId,
    namespace,
  }: StackInstanceEntity): Promise<boolean> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    if (!cluster?.kubeconfigEncrypted) return true;
    return runsWork(
      await this.k8s.listPodsByLabel(
        this.encryption.decrypt(cluster.kubeconfigEncrypted),
        namespace,
        '',
      ),
    );
  }
}
