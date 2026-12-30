import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { ClusterEntity } from '../../../infrastructure/clusters/entities/cluster.entity';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import {
  CannotGoOnError,
  OutOfDateError,
} from '../../executor/executor-errors';
import { isInside } from '../../core/real-data-held.core';
import { DataHolder, DataPlace, jobsOf } from '../data-holder';
import { named } from '../data-work';
import { InstanceData, closeRun } from '../instance-data.core';
import { InstanceJobsService } from '../instance-jobs.service';
import { InstancePauseService } from '../instance-pause.service';
import { InstanceVolumesService } from '../instance-volumes.service';
import { untilGone } from '../still-there.core';
import { holdsOriginal, isStopOpen } from './original-stop.core';
import { RealCopyService } from './real-copy.service';
import { isUnfinished } from './real-data.core';

const REMOVED: Record<DataHolder['kind'], string> = {
  instance:
    'What was copied of the original was removed, and nothing of this temporary instance runs. Ask for the data of the original again, create the data empty, or remove this temporary instance.',
  clone:
    'What was copied of the original was removed, and nothing of this copy runs. Try again to copy the data once more, or give the copy up.',
};

const MAYBE_LEFT: Record<DataHolder['kind'], string> = {
  instance:
    'What was copied of the original may still be in this temporary instance, where nothing runs and no address answers. Try again, or remove it.',
  clone:
    'What was copied of the original may still be in this copy, where nothing runs and nobody can open it. Try again, or give the copy up.',
};

const STILL_STOPPED =
  'The original may still be stopped: Flui starts it again by itself once the cluster answers and its last programs have closed, and looks every ten minutes.';

/** Takes away what was copied of an original where it could not be made ready. */
@Injectable()
export class CopiedDataRemovalService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly copies: RealCopyService,
    private readonly jobs: InstanceJobsService,
    private readonly pauses: InstancePauseService,
    private readonly volumes: InstanceVolumesService,
    private readonly encryption: EncryptionService,
  ) {}

  /**
   * It cannot be made ready. Null when something of the original may be in it:
   * that goes first, and only then it ends. Otherwise what to end with.
   */
  async giveUp(
    held: DataHolder,
    message: string,
    what: string,
  ): Promise<string | null> {
    const data = await held.dataOf();
    if (data?.real?.state === 'clearing') {
      const still = holdsOriginal(data.real.stop) ? ` ${STILL_STOPPED}` : '';
      return `${message} ${MAYBE_LEFT[held.kind]}${still}`;
    }
    if (!isUnfinished(data) || !isInside(data)) return message;
    Object.assign(data.real, { state: 'clearing', failure: what });
    await this.write(held, data);
    return null;
  }

  /**
   * Takes away what was copied into an instance that could not be made ready,
   * by what is recorded of it and not by what it should be. Null when there is
   * nothing to take away; throws why it was once it is gone.
   */
  async clear(
    held: DataHolder,
    instance: DataPlace,
    assertCurrent: () => Promise<void>,
  ): Promise<string | null> {
    const data = await held.dataOf();
    const { state } = data?.real ?? {};
    if (state !== 'clearing' && state !== 'cleared') return null;
    // Asked for again meanwhile: whatever is there is thrown away first.
    const { again } = instance.dataWanted ?? {};
    if (again && again.generation > (data.renewed ?? 0)) return null;
    if (state === 'cleared') return this.endAsRemoved(held, data);
    const { namespace } = instance;
    const cluster = await this.clusters.findOne({
      where: { id: instance.clusterId },
    });
    if (!cluster?.kubeconfigEncrypted) {
      throw new Error('The cluster cannot be reached.');
    }
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    const apps = await this.applications.find({
      where: { ...held.members, deletedAt: IsNull() },
    });
    const isOpen = isStopOpen(data.real.stop);
    const copied = await this.copies.close(kubeconfig, namespace, data);
    if (isOpen && !isStopOpen(data.real.stop)) await this.write(held, data);
    const w = {
      held,
      data,
      kubeconfig,
      save: () => this.write(held, data),
      assertCurrent,
    };
    const running = await this.pauses.stopAll(w, apps);
    if (running.length)
      return `${named(running.map((a) => a.componentName))} to stop`;
    await assertCurrent();
    const jobsAreGone =
      copied && (await this.jobs.clear(kubeconfig, namespace, jobsOf(held)));
    const jobs = await untilGone(w, 'its last jobs to go', !jobsAreGone);
    if (jobs) return jobs;
    let left = 0;
    const place = { owns: held.owns, namespace, kubeconfig, assertCurrent };
    for (const app of apps) left += await this.volumes.drop(place, app);
    if (data.saving) left += await this.volumes.dropKept(place, data);
    const last = await untilGone(w, 'the copied data to be removed', left > 0);
    if (last) return last;
    for (const run of data.runs) {
      closeRun(run);
      delete run.log;
    }
    Object.assign(data, {
      applied: {},
      linesFrom: new Date().toISOString(),
      restoring: undefined,
      saving: undefined,
    });
    Object.assign(data.real, { state: 'cleared', databases: [], copied: [] });
    await this.write(held, data);
    return this.endAsRemoved(held, data);
  }

  /** What it ends with, and what of the original is there all the same. */
  private async endAsRemoved(
    held: DataHolder,
    { real, saved }: InstanceData,
  ): Promise<never> {
    const keys = await held.keysKept();
    throw new CannotGoOnError(
      [
        `${real.failure} ${REMOVED[held.kind]}`,
        saved?.real &&
          'What was saved of an earlier copy is still in it, until it is removed.',
        keys.length &&
          `It also keeps in its settings the keys of the original it was given, until it is removed: ${keys.join(', ')}.`,
      ]
        .filter(Boolean)
        .join(' '),
    );
  }

  private async write(held: DataHolder, data: InstanceData): Promise<void> {
    if (await held.writeData(data)) return;
    throw new OutOfDateError('Something else is wanted of it now.');
  }
}
