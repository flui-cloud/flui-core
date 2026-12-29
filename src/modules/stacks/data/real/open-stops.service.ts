import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationReconciliationService } from '../../../applications/services/application-reconciliation.service';
import { VolumePauseLeaseService } from '../../../applications/services/volume-pause-lease.service';
import { ClusterEntity } from '../../../infrastructure/clusters/entities/cluster.entity';
import { isGone } from '../../../infrastructure/clusters/utils/cluster-lifecycle.util';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { StackInstanceEntity } from '../../entities/stack-instance.entity';
import { StackEntity } from '../../entities/stack.entity';
import { CopyOfStack, copiesOf } from '../../release-hold';
import type { InstanceData } from '../instance-data.core';
import {
  TOO_LONG,
  type StoppedWorkload,
  holdsOriginal,
} from './original-stop.core';

/** What is left of a stop past its time. `unseen`: the cluster did not answer. */
export type Left = 'back' | 'stopped' | 'unseen';

/** Somebody waits for the answer. */
const ANSWERS_WITHIN_MS = 5_000;

const isOpenIn = (data: string) =>
  `${data} #>> '{real,stop,state}' IN ('stopping', 'stopped', 'over') AND ${data} #>> '{real,stop,endedAt}' IS NULL`;
const WITH_OPEN_STOPS = `SELECT "stackId"::text FROM stack_instances WHERE "stackId" IS NOT NULL AND ${isOpenIn('data')} UNION SELECT cloning #>> '{from,stackId}' FROM stacks WHERE ${isOpenIn("(cloning -> 'data')")}`;

export const isHeldBy = ({ data }: CopyOfStack): boolean =>
  holdsOriginal(data?.real?.stop);

export const isPastItsTime = ({ data }: CopyOfStack): boolean =>
  Date.now() >= Date.parse(data.real.stop.until);

/**
 * A copy that failed may be gone over by nobody any more, while what gives the
 * original back knows only of the cluster. This writes down that it is back.
 */
@Injectable()
export class OpenStopsService {
  private readonly logger = new Logger(OpenStopsService.name);
  private going = false;

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly encryption: EncryptionService,
    private readonly lease: VolumePauseLeaseService,
    private readonly shown: ApplicationReconciliationService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async round(): Promise<void> {
    if (this.going) return;
    this.going = true;
    const { manager } = this.clusters;
    try {
      const found: Array<{ stackId: string }> =
        await manager.query(WITH_OPEN_STOPS);
      for (const { stackId } of found) {
        const copies = await copiesOf(manager, stackId);
        for (const copy of copies.filter(isHeldBy).filter(isPastItsTime)) {
          await this.look(copy);
        }
      }
    } catch (error) {
      this.logger.warn(`Stopped originals: ${error.message}`);
    } finally {
      this.going = false;
    }
  }

  /** Whether what a copy stopped runs again, past its time. When it does, that is written down. */
  async look(copy: CopyOfStack, kubeconfig?: string): Promise<Left> {
    const { workloads } = copy.data.real.stop;
    try {
      const reach = kubeconfig ?? (await this.kubeconfigOf(copy.clusterId));
      const isStopped =
        reach && (await inTime(this.lease.isAnyPaused(reach, workloads)));
      if (isStopped) return 'stopped';
      await this.close(copy);
      if (reach) this.lookAgain(reach, workloads);
      return 'back';
    } catch (error) {
      this.logger.warn(
        `Not known whether what "${copy.name}" stopped runs again: ${error.message}`,
      );
      return 'unseen';
    }
  }

  /**
   * What is shown of each application that was started again, as soon as it
   * answers and not at the next check of all. One that does not come back is
   * looked at too, and is shown as it is. Nobody waits for this.
   */
  lookAgain(kubeconfig: string, workloads: StoppedWorkload[]): void {
    for (const app of new Set(workloads.map((w) => w.app))) {
      const own = workloads.filter((w) => w.app === app && runsAlways(w));
      void this.lease
        .waitUntilReady(kubeconfig, own)
        .then(() => this.shown.reconcileObserved(app))
        .catch((error) =>
          this.logger.warn(`Not looked at after its stop: ${error.message}`),
        );
    }
  }

  /** Null when the cluster is gone, and the original with it. */
  private async kubeconfigOf(id: string): Promise<string | null> {
    const cluster = await this.clusters.findOne({
      where: { id },
      withDeleted: true,
    });
    if (!cluster || isGone(cluster)) return null;
    if (!cluster.kubeconfigEncrypted) throw new Error('it cannot be reached');
    return this.encryption.decrypt(cluster.kubeconfigEncrypted);
  }

  /** From what is there now: whoever works on the copy may have written since. */
  private close({ id, isPermanent, data }: CopyOfStack): Promise<void> {
    const { at } = data.real.stop;
    return this.clusters.manager.transaction(async (manager) => {
      const lock = { mode: 'pessimistic_write' } as const;
      if (isPermanent) {
        const row = await manager.findOne(StackEntity, { where: { id }, lock });
        if (!isEnded(row?.cloning?.data, at)) return;
        await manager.update(StackEntity, { id }, {
          cloning: row.cloning,
          updatedAt: () => '"updatedAt"',
        } as never);
        return;
      }
      const row = await manager.findOne(StackInstanceEntity, {
        where: { id },
        select: { id: true, data: true as never },
        lock,
      });
      if (!isEnded(row?.data, at)) return;
      await manager.update(StackInstanceEntity, { id }, {
        data: row.data,
      } as never);
    });
  }
}

const runsAlways = ({ kind }: StoppedWorkload) => kind !== 'CronJob';

/** Ends it in there, unless it did already or another one is there by now. */
function isEnded(data: InstanceData | null | undefined, at: string): boolean {
  const stop = data?.real?.stop;
  if (!holdsOriginal(stop) || stop.at !== at) return false;
  stop.endedAt = new Date().toISOString();
  // It ran again before all of it was copied: whoever goes on with the copy has to find that.
  if (stop.state !== 'over') stop.lost ??= TOO_LONG;
  return true;
}

async function inTime<T>(asked: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('its cluster did not answer in time')),
      ANSWERS_WITHIN_MS,
    );
  });
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}
