import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { digestIn } from '../../applications/utils/image-digest.util';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { isGone } from '../../infrastructure/clusters/utils/cluster-lifecycle.util';
import type { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import type { SnapshotComponent } from '../core/stack-snapshot.core';
import {
  CopyComponentsService,
  CopyData,
  CopyWork,
  rowOf,
  versionsOf,
} from '../executor/copy-components.service';
import { CannotGoOnError, OutOfDateError } from '../executor/executor-errors';
import { SAVE_CUT_SHORT, said } from './run-words.core';
import { comesAfter, toRun, isDatastore } from './steps-to-run.core';
import { InstanceStepsService } from './instance-steps.service';
import { InstanceRenewalService } from './instance-renewal.service';
import { CopiedDataRemovalService } from './real/copied-data-removal.service';
import { DataHolder, DataPlace, jobsOf } from './data-holder';
import { DataWork, digestOf } from './data-work';
import { DefinitionsService } from './definitions/definitions.service';
import {
  InstanceData,
  isGoing,
  isHalfGone,
  isWorthKeeping,
  newData,
} from './instance-data.core';
import { InstanceJobsService } from './instance-jobs.service';
import { InstancePauseService } from './instance-pause.service';
import { InstanceSavesService } from './instance-saves.service';
import { isStopOpen } from './real/original-stop.core';
import { OriginalStopService } from './real/original-stop.service';
import { RealCopyService } from './real/real-copy.service';
import { isUnfinished } from './real/real-data.core';
import { RealDataService } from './real/real-data.service';
import { StepRunnerService } from './step-runner.service';
import { THEN_TRY_AGAIN } from './still-there.core';

/**
 * What is done to the data of an instance around its releases: the steps of
 * each flui.yaml, what is saved before an update, data made again. Every call
 * does what can be done now and returns, and what it began is recorded first.
 */
@Injectable()
export class InstanceDataService {
  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly components: CopyComponentsService,
    private readonly runner: StepRunnerService,
    private readonly jobs: InstanceJobsService,
    private readonly pauses: InstancePauseService,
    private readonly saves: InstanceSavesService,
    private readonly real: RealDataService,
    private readonly removal: CopiedDataRemovalService,
    private readonly copies: RealCopyService,
    private readonly encryption: EncryptionService,
    private readonly definitions: DefinitionsService,
    private readonly stops: OriginalStopService,
    private readonly steps: InstanceStepsService,
    private readonly renewal: InstanceRenewalService,
  ) {}

  assertMayCarry(
    ...asked: Parameters<RealDataService['assertMayCarry']>
  ): Promise<void> {
    return this.real.assertMayCarry(...asked);
  }

  /**
   * What comes before any release: a job that still goes on, data to make
   * again, data to save. `awaited` is what is still being done, and nothing
   * may be released before it is null. Without data of its own it does nothing.
   */
  async prepare(
    held: DataHolder,
    instance: DataPlace,
    work: CopyWork,
  ): Promise<{ awaited: string | null; data: CopyData }> {
    const w = await this.open(held, instance, work);
    work.data = this.around(w);
    const awaited = await this.before(w);
    return { awaited, data: work.data };
  }

  /** From here on somebody may use it. Said before it has an address, and never taken back. */
  async ready(held: DataHolder): Promise<void> {
    const data = await held.dataOf();
    if (!data?.neverReady) return;
    delete data.neverReady;
    if (await held.writeData(data)) return;
    throw new OutOfDateError('Something else is wanted of it now.');
  }

  /**
   * Data of the original that could not be made ready goes before anything
   * else is looked at, even when the instance itself is no longer whole.
   */
  clear(
    held: DataHolder,
    instance: DataPlace,
    assertCurrent: () => Promise<void>,
  ): Promise<string | null> {
    return this.removal.clear(held, instance, assertCurrent);
  }

  /** What to end with, or null when what was copied has to go first. */
  async giveUp(
    held: DataHolder,
    message: string,
    what: string,
  ): Promise<string | null> {
    const last = await this.removal.giveUp(held, message, what);
    if (last === null) return null;
    const data = await held.dataOf();
    if (!data) return last;
    const said = (await this.callOff(held, data)) ?? { also: '' };
    return [
      said.isOver ? last.replace(` ${THEN_TRY_AGAIN}`, '') : last,
      said.also,
      data.saving?.generation && !data.saving.failed && SAVE_CUT_SHORT,
      data.suspended?.length &&
        'Its scheduled jobs are held back too, until it runs again.',
    ]
      .filter(Boolean)
      .join(' ');
  }

  /**
   * A request for other data that stops before any of the old went is over:
   * what comes next is asked of the data that is there, and never throws it
   * away. Null when nobody asked, or there is nothing worth keeping.
   */
  private async callOff(
    held: DataHolder,
    data: InstanceData,
  ): Promise<{ isOver?: true; also: string } | null> {
    const { again } = (await held.wantedOf()) ?? {};
    if (!again || again.generation <= (data.renewed ?? 0)) return null;
    if (!isWorthKeeping(data)) return null;
    if (isHalfGone(data)) {
      return {
        also: 'Some of the old data may be gone already, so nothing of it runs until its data is whole. Try again to go on with what was asked for it, or start again with empty data.',
      };
    }
    data.renewed = again.generation;
    data.runs = data.runs.filter((r) => r.kind !== 'look');
    if (again.from === 'real' && !data.real && !data.saved?.real) {
      data.neverCame = again.generation;
    }
    if (!(await held.writeData(data, again.versionsBefore))) {
      throw new OutOfDateError('Something else is wanted of it now.');
    }
    const isStopped = Object.keys(data.paused).length > 0;
    return {
      isOver: true,
      also: `None of its data was touched, and it is not going to be: what was asked for it is over.${isStopped ? ' What was running is stopped: try again to start all of it as it was, or ask for the data once more.' : ' Ask for it once more if it is still wanted.'}`,
    };
  }

  /**
   * Before what was made is removed: nothing goes on reading the original, nor
   * writing where nobody looks. Nothing runs on a cluster that is gone.
   */
  async stopJobs(held: DataHolder, place: DataPlace): Promise<boolean> {
    const data = await held.dataOf();
    if (!data) return true;
    const cluster = await this.clusters.findOne({
      where: { id: place.clusterId },
    });
    if (cluster && isGone(cluster)) return true;
    const kubeconfig = await this.kubeconfigOf(place);
    const isOpen = isStopOpen(data.real?.stop);
    const isClosed = await this.copies.close(kubeconfig, place.namespace, data);
    if (isOpen && !isStopOpen(data.real.stop)) await held.writeData(data);
    return (
      isClosed && this.jobs.clear(kubeconfig, place.namespace, jobsOf(held))
    );
  }

  private async kubeconfigOf({ clusterId }: DataPlace): Promise<string> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    if (!cluster?.kubeconfigEncrypted) {
      throw new Error('The cluster cannot be reached.');
    }
    return this.encryption.decrypt(cluster.kubeconfigEncrypted);
  }

  private async open(
    held: DataHolder,
    instance: DataPlace,
    work: CopyWork,
  ): Promise<DataWork> {
    const kubeconfig = await this.kubeconfigOf(instance);
    const known = await held.dataOf();
    const data = known ?? newData('empty');
    const save = async () => {
      if (await held.writeData(data)) return;
      throw new OutOfDateError('Something else is wanted of it now.');
    };
    if (!known) {
      // Released before anything of this was recorded: its data is not empty.
      for (const component of work.snapshot.components) {
        const app = rowOf(component, work);
        const latest = await this.components.latestOf(app);
        const { imageRef } = (latest?.metadata ?? {}) as { imageRef?: string };
        const digest = imageRef && digestIn(imageRef);
        if (digest) data.applied[app.id] = digest;
      }
      if (!Object.keys(data.applied).length) data.neverReady = true;
      await save();
    }
    const w: DataWork = {
      held,
      instance,
      namespace: instance.namespace,
      kubeconfig,
      work,
      versions: versionsOf(work),
      data,
      wanted: instance.dataWanted ?? {},
      save,
      originals: (component) => this.real.originalsFor(w, component),
    };
    return w;
  }

  private async before(w: DataWork): Promise<string | null> {
    const { data, wanted } = w;
    const original = await this.stops.watch(w);
    if (original) return original;
    const isWaiting =
      !!wanted.again && wanted.again.generation > (data.renewed ?? 0);
    const going = await this.followed(w, isWaiting);
    if (going) return going;
    const saves =
      !!wanted.save && wanted.save.generation > (data.savedFor ?? 0);
    if (!saves && data.saving?.generation) {
      // Nobody wants it any more: what there is of it only has to go.
      data.saving.generation = 0;
      await w.save();
    }
    if (isWaiting) {
      const left = await this.renewal.renew(w, wanted.again);
      if (left) return left;
    }
    const back = await this.putBack(w);
    if (back) return back;
    await this.steps.plan(w);
    await this.steps.assertCertain(w);
    const left = await this.bringReal(w);
    if (left) return left;
    if (saves && wanted.save.generation > (data.savedFor ?? 0)) {
      return this.saves.save(w, wanted.save);
    }
    return null;
  }

  /** The files of the original, and the end of its copy where no step is left to run on it. */
  private async bringReal(w: DataWork): Promise<string | null> {
    const { data } = w;
    const files = await this.real.copyFiles(w);
    if (files) return files;
    if (
      data.real?.state === 'preparing' &&
      !w.work.snapshot.components.some((c) => toRun(w, c).length)
    ) {
      return this.real.finish(w);
    }
    return null;
  }

  /** What still goes on and has to end first. */
  private async followed(
    w: DataWork,
    isWaiting: boolean,
  ): Promise<string | null> {
    const { data } = w;
    for (const run of data.runs.filter(isGoing)) {
      // What it copies is about to be thrown away, and may not even be read any more.
      if (isWaiting && run.kind === 'copy') continue;
      const isOn = run.backup
        ? await this.real.followBackup(w, run)
        : await this.runner.follow(w, run);
      if (isOn && !this.stops.letsGoOn(data, run)) return said(run, data);
    }
    return null;
  }

  private async putBack(w: DataWork): Promise<string | null> {
    const { data } = w;
    if (data.restoring?.length) {
      await this.steps.assertCertain(w);
      return this.saves.putBack(w);
    }
    if (data.begun) {
      throw new CannotGoOnError(
        'Some of the old data is gone, and nothing says what comes instead. Start again with empty data, or put back what was saved.',
      );
    }
    return null;
  }

  /** What `CopyComponentsService` asks around each release. */
  private around(w: DataWork): CopyData {
    const { data } = w;
    return {
      paused: (app, latest) => data.paused[app.id] === latest.id,
      changed: (app) =>
        data.runs.some(
          (r) =>
            r.component === app.id &&
            r.kind === 'step' &&
            r.on === 'update' &&
            r.state === 'done' &&
            r.digest === data.applied[app.id],
        ),
      preparesWithout: (component, missing) => {
        if (!toRun(w, component).length) return false;
        const missed = w.work.snapshot.components.filter((c) =>
          missing.includes(c.applicationId),
        );
        if (isUnfinished(data)) return !missed.some((c) => isDatastore(w, c));
        return (
          !!data.applied[rowOf(component, w.work).id] &&
          missed.every((c) => rowOf(c, w.work).id in data.paused)
        );
      },
      heldBack: () => isUnfinished(data),
      over: async () => {
        await this.pauses.letSchedulesStart(w);
        return this.saves.tidy(w);
      },
      before: (component, app, latest) =>
        this.beforeRelease(w, component, app, latest),
      running: async (component, app) => {
        await this.pauses.theOthers(w, app);
        // Messages go into topics, and secrets into a store that is open.
        return (
          (await this.definitions.bringIn(w, component)) &&
          this.real.copyIn(w, component)
        );
      },
    };
  }

  private async beforeRelease(
    w: DataWork,
    component: SnapshotComponent,
    app: ApplicationEntity,
    latest: InfrastructureOperationEntity | null,
  ): Promise<boolean> {
    const waitsForReal = isUnfinished(w.data) && !isDatastore(w, component);
    if (waitsForReal && w.data.real.state === 'copying') return false;
    if (comesAfter(w, component)) return false;
    if (w.data.applied[app.id] !== digestOf(w, component)) {
      if (!(await this.steps.areOver(w, component, app))) return false;
      if (comesAfter(w, component)) return false;
    }
    if (waitsForReal) return false;
    await this.pauses.oneFirst(w, app, latest);
    return true;
  }
}
