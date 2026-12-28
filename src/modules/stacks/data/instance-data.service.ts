import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import type {
  InitOccasion,
  InitStep,
} from '../../applications/utils/application-init.util';
import { digestIn } from '../../applications/utils/image-digest.util';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { isGone } from '../../infrastructure/clusters/utils/cluster-lifecycle.util';
import type { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { inOrder } from '../core/copy-settle.core';
import { isInside } from '../core/real-data-held.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../core/stack-snapshot.core';
import {
  CopyComponentsService,
  CopyData,
  CopyWork,
  rowOf,
  versionsOf,
} from '../executor/copy-components.service';
import {
  CannotGoOnError,
  OutOfDateError,
  StepFailedError,
} from '../executor/executor-errors';
import { DataHolder, DataPlace, jobsOf } from './data-holder';
import { DataWork, digestOf, named } from './data-work';
import { isKeptOn } from './definitions/definitions.core';
import { DefinitionsService } from './definitions/definitions.service';
import {
  DataRun,
  InstanceData,
  dataOf,
  databaseCalled,
  doubtIn,
  holdsData,
  NOT_WHOLE_SAVED,
  closeRun,
  isGoing,
  isHalfGone,
  isWorthKeeping,
  newData,
  nextOf,
  occasionIn,
  reaches,
  savedIn,
  savingWords,
} from './instance-data.core';
import { InstanceJobsService } from './instance-jobs.service';
import { InstancePauseService } from './instance-pause.service';
import { InstanceSavesService, placeOf } from './instance-saves.service';
import { InstanceVolumesService } from './instance-volumes.service';
import { isStopOpen } from './real/original-stop.core';
import { OriginalStopService } from './real/original-stop.service';
import { RealCopyService } from './real/real-copy.service';
import { isUnfinished } from './real/real-data.core';
import { RealDataService } from './real/real-data.service';
import { StepPlansService } from './step-plans.service';
import { StepRunnerService } from './step-runner.service';
import { NotStoppedError, THEN_TRY_AGAIN, untilGone } from './still-there.core';
import { engineOf, isStore } from './step-scripts.core';

/**
 * What is done to the data of an instance around its releases: the steps of
 * each flui.yaml, what is saved before an update, data made again. Every call
 * does what can be done now and returns, and what it began is recorded first.
 */
@Injectable()
export class InstanceDataService {
  constructor(
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly components: CopyComponentsService,
    private readonly plans: StepPlansService,
    private readonly runner: StepRunnerService,
    private readonly jobs: InstanceJobsService,
    private readonly pauses: InstancePauseService,
    private readonly volumes: InstanceVolumesService,
    private readonly saves: InstanceSavesService,
    private readonly real: RealDataService,
    private readonly copies: RealCopyService,
    private readonly encryption: EncryptionService,
    private readonly definitions: DefinitionsService,
    private readonly stops: OriginalStopService,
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
    return this.real.clear(held, instance, assertCurrent);
  }

  /** What to end with, or null when what was copied has to go first. */
  async giveUp(
    held: DataHolder,
    message: string,
    what: string,
  ): Promise<string | null> {
    const last = await this.real.giveUp(held, message, what);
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
    for (const run of data.runs.filter(isGoing)) {
      // What it copies is about to be thrown away, and may not even be read any more.
      if (isWaiting && run.kind === 'copy') continue;
      const isOn = run.backup
        ? await this.real.followBackup(w, run)
        : await this.runner.follow(w, run);
      if (isOn && !this.stops.letsGoOn(data, run)) return said(run, data);
    }
    const saves =
      !!wanted.save && wanted.save.generation > (data.savedFor ?? 0);
    if (!saves && data.saving?.generation) {
      // Nobody wants it any more: what there is of it only has to go.
      data.saving.generation = 0;
      await w.save();
    }
    if (isWaiting) {
      const left = await this.renew(w, wanted.again);
      if (left) return left;
    }
    if (data.begun && !data.restoring?.length) {
      throw new CannotGoOnError(
        'Some of the old data is gone, and nothing says what comes instead. Start again with empty data, or put back what was saved.',
      );
    }
    if (data.restoring?.length) {
      await this.assertCertain(w);
      const left = await this.saves.putBack(w);
      if (left) return left;
    }
    await this.plan(w);
    await this.assertCertain(w);
    const files = await this.real.copyFiles(w);
    if (files) return files;
    if (
      data.real?.state === 'preparing' &&
      !w.work.snapshot.components.some((c) => this.toRun(w, c).length)
    ) {
      const left = await this.real.finish(w);
      if (left) return left;
    }
    if (saves && wanted.save.generation > (data.savedFor ?? 0)) {
      return this.saves.save(w, wanted.save);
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
        if (!this.toRun(w, component).length) return false;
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
    if (this.comesAfter(w, component)) return false;
    if (w.data.applied[app.id] !== digestOf(w, component)) {
      if (!(await this.steps(w, component, app))) return false;
      if (this.comesAfter(w, component)) return false;
    }
    if (waitsForReal) return false;
    await this.pauses.oneFirst(w, app, latest);
    return true;
  }

  /** Others still have steps to run on the same data, so this one would meet it half prepared. */
  private comesAfter(w: DataWork, component: SnapshotComponent): boolean {
    const { snapshot } = w.work;
    const own = this.databasesOf(w, component);
    // The order they are released in: what one needs is prepared before it.
    const ordered = inOrder({
      components: snapshot.components.map((source) => ({ source })),
    }).map((c) => c.source);
    const at = ordered.indexOf(component);
    const waits = this.toRun(w, component).length > 0;
    const stopped = rowOf(component, w.work).id in w.data.paused;
    // What it stopped for its update stays so, even what it needs to run.
    const holds = (other: SnapshotComponent) =>
      !reaches(other, component, snapshot) ||
      (!waits && stopped && !!w.data.applied[rowOf(other, w.work).id]);
    return ordered.some(
      (other, i) =>
        other !== component &&
        this.toRun(w, other).length > 0 &&
        (!waits || i < at) &&
        holds(other) &&
        // Whoever holds the data has to run for the steps on it to.
        this.databasesOf(w, other).some(
          (d) => d !== component && own.includes(d),
        ),
    );
  }

  /** The steps its next release has to wait for. */
  private toRun(w: DataWork, component: SnapshotComponent): InitStep[] {
    const app = rowOf(component, w.work);
    const digest = digestOf(w, component);
    const plan = w.data.plans[app.id];
    if (w.data.applied[app.id] === digest || plan?.digest !== digest) return [];
    return plan.steps.filter((s) =>
      s.on.includes(this.occasionOf(w, component, s)),
    );
  }

  /** What a step is run for. Data that was prepared once is only ever updated. */
  private occasionOf(
    { data, work }: DataWork,
    component: SnapshotComponent,
    step: InitStep,
  ): InitOccasion {
    const { real, started } = data;
    if (data.applied[rowOf(component, work).id]) return 'update';
    if (started !== 'restored' || !real) return started;
    return occasionIn(step, component, work.snapshot, (c) =>
      real.databases.includes(rowOf(c, work).id),
    );
  }

  /** The data of the instance its steps may change: what it reads, and what they name. */
  private databasesOf(
    w: DataWork,
    component: SnapshotComponent,
  ): SnapshotComponent[] {
    const { snapshot } = w.work;
    const called = this.toRun(w, component).flatMap((step) =>
      namedBy(step, component, snapshot),
    );
    return [...new Set([...dataOf(component, snapshot), ...called])];
  }

  /** True once every step of this version is over and its release may begin. */
  private async steps(
    w: DataWork,
    component: SnapshotComponent,
    app: ApplicationEntity,
  ): Promise<boolean> {
    const { data } = w;
    const digest = digestOf(w, component);
    const databases = this.databasesOf(w, component);
    const steps = this.toRun(w, component);
    if (steps.length) {
      const notYet = databases.some(
        (d) =>
          d !== component &&
          (!isUnfinished(data) || isDatastore(w, d)) &&
          rowOf(d, w.work).status !== ApplicationStatus.RUNNING,
      );
      if (notYet) return false;
    }
    const users = [...new Set([...this.usersOf(w, databases), component])];
    for (const step of steps) {
      const on = this.occasionOf(w, component, step);
      const at = { component: app.id, step, on, digest };
      const next = nextOf(data, at);
      if (next.do === 'done') continue;
      const kept = on === 'update' && step.onFailure === 'keep';
      if (on === 'update') {
        // One that is still starting may be changing the data by itself.
        if ((await this.components.unsettled(w.work, users)).length) {
          return false;
        }
        const label = component.label;
        try {
          if (!kept && (await this.pauses.stop(w, users)).length) return false;
          const serving = databases.filter((d) => !users.includes(d));
          if ((await this.pauses.quiet(w, serving)).length) return false;
        } catch (error) {
          if (!(error instanceof NotStoppedError)) throw error;
          throw await this.notBegun(w, { component: app.id, on, label }, error);
        }
      }
      const run = {
        kind: next.do === 'start' ? next.kind : next.run.kind,
        ...at,
        step: step.name,
        ...(step.required === false ? { optional: true } : {}),
        ...(step.repeatable ? { repeatable: true } : {}),
        ...(kept && !(app.id in data.paused) ? { kept } : {}),
      };
      try {
        await (next.do === 'resume'
          ? this.runner.resume(w, next.run, { step })
          : this.runner.begin(w, run, { step }));
      } catch (error) {
        throw await this.notBegun(w, { ...run, label: component.label }, error);
      }
      return false;
    }
    if (isUnfinished(data)) this.real.noteChecked(w, component);
    data.applied[app.id] = digest;
    this.close(data, (r) => r.component === app.id && r.on !== null);
    await w.save();
    return true;
  }

  private usersOf(
    { work }: DataWork,
    databases: SnapshotComponent[],
  ): SnapshotComponent[] {
    return work.snapshot.components.filter((c) =>
      databases.includes(c)
        ? // A database on its own goes on serving the step.
          dataOf(c, work.snapshot).length > 1 || !isDatabase(c, work)
        : dataOf(c, work.snapshot).some((d) => databases.includes(d)),
    );
  }

  /** Null once the old data is gone and everything is ready to start on new. */
  private async renew(
    w: DataWork,
    { from, generation }: NonNullable<DataWork['wanted']['again']>,
  ): Promise<string | null> {
    const { data, work } = w;
    const { components } = work.snapshot;
    const { kubeconfig, namespace } = w;
    // What it was being filled with goes first: nothing after this may stop that.
    const loads = data.runs.filter((r) => r.kind === 'copy' && !r.closed);
    if (loads.length) {
      const isThere = !(await this.copies.close(kubeconfig, namespace, data));
      const loading = await untilGone(w, 'its last jobs to go', isThere);
      if (loading) return loading;
      loads.forEach(closeRun);
      await w.save();
    }
    const saved = from === 'saved' ? savedIn(data) : undefined;
    if (from === 'saved' && !saved) throw new CannotGoOnError(NOT_WHOLE_SAVED);
    if (saved) {
      const left = await this.saves.lookAtSaved(w, saved);
      if (left) return left;
    }
    let real = saved?.real;
    if (from === 'real') {
      await this.plan(w, { all: true });
      const taking = await this.real.takeBackups(w);
      if (taking) return taking;
      real = await this.real.stateFor(w, generation);
      // Nobody may get to it, nor it to anybody, from before the data is there.
      await work.beforeRelease();
      await work.closeAddresses?.();
    }
    const stores = components.filter(holdsData);
    // What keeps data in memory only has some of it too, until it stops.
    const all = !!saved || from === 'real' || isInside(data);
    const reads = (c: SnapshotComponent) => dataOf(c, work.snapshot).length > 0;
    const users = components.filter((c) => all || reads(c));
    // What somebody stopped starts only for what is done anew.
    const starts = (c: SnapshotComponent) =>
      from === 'real' || (!saved && reads(c));
    const moving = await this.components.releasing(work, users);
    if (moving.length) return named(moving);
    const stopping = [
      ...(await this.pauses.stop(
        w,
        users.filter((c) => !starts(c)),
      )),
      ...(await this.pauses.stop(w, users.filter(starts), {
        startsAfter: true,
      })),
    ];
    if (stopping.length) return `${named(stopping)} to stop`;
    const place = placeOf(w);
    // A volume does not go while anything has it, and the others would by then.
    const volumes = [];
    for (const store of stores) {
      volumes.push(
        ...(await this.volumes.runningOn(place, rowOf(store, work))),
      );
    }
    const open = await this.pauses.others(w, volumes, { mayRead: true });
    if (open) return open;
    await work.assertCurrent();
    const jobsAreGone = await this.runner.clear(w);
    const jobs = await untilGone(w, 'its last jobs to go', !jobsAreGone);
    if (jobs) return jobs;
    if (!data.begun) {
      data.begun = generation;
      await w.save();
    }
    let left = 0;
    for (const store of stores) {
      left += await this.volumes.drop(place, rowOf(store, work));
    }
    left += await this.volumes.dropKept(place, data);
    const old = await untilGone(w, 'the old data to be removed', left > 0);
    if (old) return old;
    const ids = stores.map((c) => rowOf(c, work).id);
    await this.installAgain(w, ids, saved ? ids : (real?.databases ?? []));
    // One whose data is in memory only is set up again whatever is put back.
    const kept = components
      .filter((c) => isKeptOn(c, dataOf(c, work.snapshot)))
      .map((c) => rowOf(c, work).id);
    const definitions = saved?.definitions.filter((r) =>
      kept.includes(r.component),
    );
    Object.assign(data, {
      runs: definitions ?? [],
      renewed: generation,
      ...(isInside(data) ? { linesFrom: new Date().toISOString() } : {}),
      // One asked for before was of the data that is gone.
      savedFor: generation,
      applied: { ...saved?.applied },
      restoring: saved?.volumes.map((v) => v.claim),
      saving: undefined,
      // Until all that was saved is back, it has neither.
      begun: saved ? data.begun : undefined,
      still: undefined,
      measured: undefined,
      neverCame: real ? undefined : data.neverCame,
      real,
      started: real ? 'restored' : 'empty',
    });
    await w.save();
    return null;
  }

  /** Its first password and the like were in the data. With that of the original, they still are. */
  private async installAgain(
    { work }: DataWork,
    gone: string[],
    copied: string[],
  ): Promise<void> {
    for (const install of work.rows.installs) {
      const { applicationIds } = install;
      if (!applicationIds.some((id) => gone.includes(id))) continue;
      install.status = applicationIds.some((id) => copied.includes(id))
        ? CatalogInstallStatus.RUNNING
        : CatalogInstallStatus.INSTALLING;
      await this.installs.update(install.id, { status: install.status });
    }
  }

  /** The steps of every version about to be released, read once for each. */
  private async plan(w: DataWork, { all = false } = {}): Promise<void> {
    const { data, work, versions, instance } = w;
    for (const component of work.snapshot.components) {
      const app = rowOf(component, work);
      const digest = digestOf(w, component);
      if (data.applied[app.id] === digest && !all) continue;
      if (data.plans[app.id]?.digest === digest) continue;
      data.plans[app.id] = await this.plans.planOf(
        app,
        component,
        versions.get(component.applicationId),
        work.snapshot,
        instance.dependencyChoices,
      );
      await w.save();
    }
  }

  private async assertCertain(w: DataWork): Promise<void> {
    const { data, held, wanted } = w;
    const run = doubtIn(data, {
      generation: held.generation,
      checked: wanted.checked,
      runsAgain: (r) => {
        if (r.kind === 'restore') return !!data.restoring?.includes(r.step);
        const component = w.work.snapshot.components.find(
          (c) => rowOf(c, w.work).id === r.component,
        );
        return this.toRun(w, component).some(
          (s) => s.name === r.step && s.repeatable && s.verify,
        );
      },
    });
    if (!run) return;
    if (run.untouched) {
      throw await this.notBegun(
        w,
        run,
        new CannotGoOnError(
          `The step "${run.step}" did not run, so it changed nothing. ${run.reason}`,
          run.label,
        ),
      );
    }
    const sample = data.plans[run.component]?.steps.some(
      (s) => s.name === run.step && s.load,
    );
    throw new StepFailedError(
      run.label,
      whatFailed(run, sample),
      isUnfinished(data) && run.kind !== 'copy'
        ? `${whatHappened(run)} What it printed is not shown, because it may hold data of the original.`
        : whatHappened(run),
    );
  }

  /**
   * A step of an update that cannot begin: what it would have changed is as it
   * was, so what was stopped for it starts again, unless one before it was done.
   */
  private async notBegun(
    w: DataWork,
    { component, on, label }: Pick<DataRun, 'component' | 'on' | 'label'>,
    error: Error,
  ): Promise<Error> {
    if (on !== 'update' || !(error instanceof CannotGoOnError)) return error;
    const changed = w.data.runs.some(
      (r) =>
        r.component === component &&
        r.on === 'update' &&
        !r.closed &&
        !r.untouched &&
        r.state !== 'starting',
    );
    if (!changed) {
      await this.pauses.startAgain(w);
      return error;
    }
    return new StepFailedError(
      label,
      `${error.message.replace(`"${label}": `, '')} A step before it changed the data already, so the version before is not started again. Try again and confirm that the data is good, create the data again, or remove this temporary instance.`,
    );
  }

  private close(data: InstanceData, which: (run: DataRun) => boolean): void {
    for (const run of data.runs) if (which(run)) closeRun(run);
  }
}

/** The databases a step names, whatever it does there. */
const namedBy = (
  { sql, load, verify }: InitStep,
  component: SnapshotComponent,
  snapshot: StackSnapshot,
): SnapshotComponent[] =>
  [sql?.service, load?.service, verify?.service].flatMap(
    (s) => (s && databaseCalled(s, component, snapshot)) || [],
  );

const SAVE_CUT_SHORT =
  'All its data is as it was: saving it only reads it. Try again to start what was stopped and to save it once more.';

const isDatastore = ({ work }: DataWork, component: SnapshotComponent) =>
  isStore(rowOf(component, work));

const isDatabase = (component: SnapshotComponent, work: CopyWork): boolean =>
  !!engineOf(rowOf(component, work));

const said = ({ kind, label, step }: DataRun, data: InstanceData): string => {
  if (kind === 'look') return 'its data to be measured';
  if (kind === 'save') return savingWords(data);
  if (kind === 'restore') return 'the saved data to be put back';
  if (kind === 'copy') return `the data of "${label}" to be copied`;
  return `the step "${step}" of "${label}"`;
};

const whatHappened = ({ kind, step, reason }: DataRun): string => {
  if (kind === 'copy')
    return `The data of the original was not copied. ${reason}`;
  return kind === 'verify'
    ? `The step "${step}" ended, and its check did not pass.`
    : `The step "${step}" did not succeed. ${reason}`;
};

function whatFailed(run: DataRun, sample = false): string {
  const { kind, reason, on, kept } = run;
  const next =
    'Read its output, look at the data, then try again and confirm that it is good, create the data again, or remove this temporary instance.';
  if (kind === 'copy') return whatHappened(run);
  if (kind === 'restore') {
    return `The saved data was not put back. ${reason} Nothing of it runs, and what was saved is still there. Try again, or create the data again.`;
  }
  const running =
    on !== 'update'
      ? 'What needs this data was not started.'
      : kept
        ? 'The version that was running still runs, as its flui.yaml asks.'
        : 'What uses this data stays stopped, and the version before is not started again.';
  const changed = sample
    ? 'The sample data may be there only in part.'
    : 'The migration did not succeed. The schema may be partly changed.';
  return `${whatHappened(run)} ${changed} ${running} ${next}`;
}
