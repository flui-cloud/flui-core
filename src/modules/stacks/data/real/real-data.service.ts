import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { ApplicationStatus } from '../../../applications/enums/application-status.enum';
import { ClusterEntity } from '../../../infrastructure/clusters/entities/cluster.entity';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { factsOf } from '../../core/data-keys.core';
import type { CopyRemap } from '../../core/copy-remap.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../../core/stack-snapshot.core';
import { addressOf, rowOf } from '../../executor/copy-components.service';
import {
  CannotGoOnError,
  OutOfDateError,
} from '../../executor/executor-errors';
import { DataHolder, DataPlace, jobsOf, targetOf } from '../data-holder';
import { DataWork, named } from '../data-work';
import {
  DataRun,
  InstanceData,
  StepPlan,
  closeRun,
  lastOf,
} from '../instance-data.core';
import { InstanceJobsService } from '../instance-jobs.service';
import { InstancePauseService } from '../instance-pause.service';
import { InstanceVolumesService } from '../instance-volumes.service';
import { newCopySpace } from '../../core/instance-space.manifest';
import { isInside } from '../../core/real-data-held.core';
import { StepRunnerService } from '../step-runner.service';
import { untilGone } from '../still-there.core';
import { AskingPersonService } from './asking-person.service';
import { BackupDataService } from './backup-data.service';
import { ONLY_BACKUPS_TRAVEL, asRecorded, takenIn } from './data-choice.core';
import { anonymizedIn, copiesVolumes, uncovered } from './engines/engines.core';
import { FreshBackupsService } from './fresh-backups.service';
import { holdsOriginal, isWhole, isStopOpen } from './original-stop.core';
import { OriginalStopService } from './original-stop.service';
import { RealCopyService } from './real-copy.service';
import type { ChosenBackup } from '../restored/restored-data.service';
import {
  RealDataState,
  backupOf,
  isUnfinished,
  reencryptsFor,
} from './real-data.core';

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

/** What is written of it is read by the application as code. */
const IN_ADDRESS = /^[A-Za-z0-9\-._~%/]*$/;

const STILL_STOPPED =
  'The original may still be stopped: Flui starts it again by itself once the cluster answers and its last programs have closed, and looks every ten minutes.';

/** The data of the original in an instance, from the moment it may be copied to the one something may read it. */
@Injectable()
export class RealDataService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly person: AskingPersonService,
    private readonly copies: RealCopyService,
    private readonly runner: StepRunnerService,
    private readonly jobs: InstanceJobsService,
    private readonly pauses: InstancePauseService,
    private readonly volumes: InstanceVolumesService,
    private readonly encryption: EncryptionService,
    private readonly backups: BackupDataService,
    private readonly fresh: FreshBackupsService,
    private readonly stops: OriginalStopService,
  ) {}

  /** The new backups that were asked for, while the copy is still as it was. What is waited for, or null. */
  async takeBackups(w: DataWork): Promise<string | null> {
    const { snapshot } = w.work;
    const recorded = asRecorded(snapshot, w.instance.realData.databases);
    const wanted = takenIn(snapshot, recorded).filter(({ label }) =>
      recorded?.some((c) => c.component === label && c.fresh),
    );
    if (!wanted.length) return null;
    const sources = await this.assertMayRead(w, wanted);
    return this.fresh.take(
      w,
      wanted.map(({ label }, i) => ({ label, source: sources[i] })),
    );
  }

  /** Before anything there is thrown away for it: whoever asked still may, and it would come out as they were told. */
  async stateFor(w: DataWork, generation: number): Promise<RealDataState> {
    const { snapshot } = w.work;
    const databases = takenIn(
      snapshot,
      asRecorded(snapshot, w.instance.realData.databases),
    );
    const sources = await this.assertMayRead(w, databases);
    for (const [i, database] of databases.entries()) {
      const chosen = this.backupFor(w, database);
      if (!chosen && isAway(sources[i], w)) {
        throw new CannotGoOnError(ONLY_BACKUPS_TRAVEL, database.label);
      }
      if (!chosen) continue;
      const into = rowOf(database, w.work);
      await this.backups.assertFits(
        w,
        await this.kubeconfigOf(sources[i], w),
        chosen,
        sources[i],
        into,
        database.label,
      );
    }
    const plans = plansBySource(w);
    const bare = uncovered(snapshot, plans, databases);
    if (bare.length && !w.instance.realData.withoutAnonymization) {
      throw new CannotGoOnError(
        `${notCovered(bare.map((c) => c.label))} Nothing was copied.`,
      );
    }
    return {
      generation,
      state: databases.length ? 'copying' : 'preparing',
      databases: databases.map((c) => rowOf(c, w.work).id),
      copied: [],
      checked: {},
    };
  }

  /**
   * The files of whatever keeps some on a volume of its own, before anything of
   * the copy starts, and the stop of the original once nothing but the last of
   * it is left. What is still awaited, or null.
   */
  async copyFiles(w: DataWork): Promise<string | null> {
    const { real } = w.data;
    if (real?.state !== 'copying') return null;
    for (const component of w.work.snapshot.components) {
      const app = rowOf(component, w.work);
      if (!copiesVolumes(app)) continue;
      const run = lastOf(w.data, { kind: 'copy', component: app.id });
      // Read once, the rest of it comes with the original stopped.
      if (run?.waits && !isWhole(real.stop)) continue;
      if (!(await this.copyIn(w, component))) {
        return `the files of ${named([component.label])} to be copied`;
      }
    }
    return this.stops.advance(w, (apps) =>
      this.person.assertMayStop(w.instance.realData, apps),
    );
  }

  /** Whether a database may be filled now. One whose original is to be stopped first waits for that, and is written down as ready for it. */
  private async isItsTurn(
    { data, instance, save }: DataWork,
    app: ApplicationEntity,
    run: DataRun | undefined,
  ): Promise<boolean> {
    const { real } = data;
    if (!instance.realData.stopOriginal || copiesVolumes(app)) return true;
    if (isWhole(real.stop)) return true;
    if (run && run.state !== 'starting') return false;
    if (real.stop?.state === 'stopped') return true;
    if (!real.awaiting?.includes(app.id)) {
      real.awaiting = [...(real.awaiting ?? []), app.id];
      await save();
    }
    return false;
  }

  /** Of the cluster of the original. Null when nothing can be asked there. */
  private async kubeconfigOf(
    source: ApplicationEntity,
    w: DataWork,
  ): Promise<string | null> {
    if (!isAway(source, w)) return w.kubeconfig;
    const cluster = await this.clusters.findOne({
      where: { id: source.clusterId },
    });
    return cluster?.kubeconfigEncrypted
      ? this.encryption.decrypt(cluster.kubeconfigEncrypted)
      : null;
  }

  /** False while a database that just started still has to be filled. */
  async copyIn(w: DataWork, database: SnapshotComponent): Promise<boolean> {
    const { data, kubeconfig, namespace } = w;
    const { real } = data;
    const app = rowOf(database, w.work);
    const { id } = app;
    if (real?.state !== 'copying') return true;
    if (!real.databases.includes(id) || real.copied.includes(id)) return true;
    const run = lastOf(data, { kind: 'copy', component: id });
    if (!(await this.isItsTurn(w, app, run))) return false;
    if (run?.state === 'done') {
      const isThere = !(await this.copies.close(kubeconfig, namespace, {
        runs: [run],
      }));
      if (await untilGone(w, 'its last jobs to go', isThere)) return false;
      await this.giveKeys(w, database);
      await this.giveConnection(w, database);
      await this.giveAddresses(w);
      closeRun(run);
      real.copied.push(id);
      real.at = new Date().toISOString();
      if (real.copied.length === real.databases.length) {
        real.state = 'preparing';
      }
      await w.save();
      return true;
    }
    const [source] = await this.assertMayRead(w, [database]);
    const recorded = run?.state === 'starting' ? run : undefined;
    const from = {
      source,
      ...(copiesVolumes(source) ? { parts: await this.partsOf(w) } : {}),
    };
    const own = data.runs.filter((r) => r === recorded || r.waits);
    const ids = own.map((r) => r.id);
    const wanted = {
      kind: 'copy' as const,
      component: id,
      step: 'copy',
      on: null,
      digest: null,
      place: source.k8sNamespace,
    };
    const backup = this.backupFor(w, database);
    const load = async (place: string) => {
      await w.work.beforeRelease();
      const run =
        recorded ?? (await this.runner.record(w, { ...wanted, place, backup }));
      await this.backups.bring(w, run, database, source);
    };
    if (isAway(source, w)) {
      if (!backup)
        throw new CannotGoOnError(ONLY_BACKUPS_TRAVEL, database.label);
      await load(newCopySpace());
      return false;
    }
    await this.copies.inTurn(kubeconfig, source, ids, async () => {
      if (backup) {
        await load(wanted.place);
      } else if (recorded) {
        await this.runner.resume(w, recorded, from);
      } else {
        await this.runner.begin(w, wanted, from);
      }
    });
    return false;
  }

  /** What became of a backup on its way in. True while it goes on. */
  async followBackup(w: DataWork, run: DataRun): Promise<boolean> {
    // One whose job may not be there yet waits for its turn, as any other.
    if (run.state === 'starting') return false;
    const database = w.work.snapshot.components.find(
      (c) => rowOf(c, w.work).id === run.component,
    );
    const [source] = await this.assertMayRead(w, [database]);
    return this.backups.bring(w, run, database, source);
  }

  private backupFor(
    { instance, data }: DataWork,
    { label }: SnapshotComponent,
  ): ChosenBackup | null {
    const { databases, generation } = instance.realData;
    const choice = databases?.find((c) => c.component === label);
    if (!choice?.fresh || choice.use === 'empty') return backupOf(choice);
    const { chosen } =
      (data.fresh?.generation === generation && data.fresh.of[label]) || {};
    if (chosen) return chosen;
    throw new CannotGoOnError(
      'The new backup it was to come from is not known any more. Ask for its data again.',
      label,
    );
  }

  /** Its files say where the database of the original is, so it is told to go by its own. */
  private async giveConnection(
    w: DataWork,
    component: SnapshotComponent,
  ): Promise<void> {
    const { connection } = factsOf(component, w.work.snapshot) ?? {};
    if (!connection) return;
    const app = rowOf(component, w.work);
    const names = Object.entries(connection.variables);
    const env = [
      ...(app.env ?? []).filter((v) => !(v.name in connection.variables)),
      ...names.flatMap(([name, own]) => {
        const v = app.env?.find((e) => e.name === own);
        return v ? [{ ...v, name }] : [];
      }),
    ];
    await w.work.assertCurrent();
    await this.applications.update(app.id, { env });
    app.env = env;
  }

  /** What was copied says where the original answers, and would send people there to sign in. */
  private async giveAddresses({ work }: DataWork): Promise<void> {
    for (const component of work.snapshot.components) {
      const { address } = factsOf(component, work.snapshot) ?? {};
      const at = address && addressOf(component, work);
      if (!at) continue;
      const app = rowOf(component, work);
      const { variable, settings, write, isIn } = address;
      const own = app.env?.find((v) => v.name === variable);
      const said = this.copies.valuesOf(app).get(variable) ?? '';
      if (own?.externalSecretRef) continue;
      const missing = settings.filter((setting) => !isIn(setting, said));
      if (!missing.length) continue;
      const path = at.path.replace(/(?<!\/)\/+$/, '');
      const url = `https://${at.host}${IN_ADDRESS.test(path) ? path : ''}`;
      // First, or what is there could end or comment out what follows it.
      const value = [
        missing.map((setting) => write(setting, url)).join(' '),
        said,
      ]
        .filter(Boolean)
        .join('\n');
      const env = [
        ...(app.env ?? []).filter((v) => v !== own),
        own?.secret
          ? {
              name: variable,
              value: this.encryption.encrypt(value),
              secret: true,
            }
          : { name: variable, value },
      ];
      await work.assertCurrent();
      await this.applications.update(app.id, { env });
      app.env = env;
    }
  }

  private partsOf({ work }: DataWork): Promise<ApplicationEntity[]> {
    return this.applications.find({
      where: {
        id: In(work.snapshot.components.map((c) => c.applicationId)),
      },
    });
  }

  /** A key an application had of the original is another one in the copy: before it starts, it is given that. */
  private async giveKeys(
    w: DataWork,
    database: SnapshotComponent,
  ): Promise<void> {
    const { components } = w.work.snapshot;
    const sources = await this.partsOf(w);
    const sourceOf = (c: SnapshotComponent) =>
      sources.find((a) => a.id === c.applicationId);
    if (!sourceOf(database)) return;
    const changed = await this.copies.keysChanged(
      w,
      rowOf(database, w.work),
      sourceOf(database),
    );
    if (!changed.size) return;
    for (const component of components) {
      const source = sourceOf(component);
      if (!source || component === database) continue;
      const app = rowOf(component, w.work);
      const has = this.copies.valuesOf(app);
      const env = [...(app.env ?? [])];
      for (const [name, old] of this.copies.valuesOf(source)) {
        const key = changed.get(old);
        const at = env.findIndex((v) => v.name === name);
        // What somebody gave it on purpose stays.
        if (!key || (at >= 0 && !env[at].pending && has.get(name) !== old)) {
          continue;
        }
        const value = this.encryption.encrypt(key);
        const { pending: _, ...rest } = env[at] ?? { name };
        env.splice(at < 0 ? env.length : at, 1, {
          ...rest,
          value,
          secret: true,
        });
      }
      if (env.every((v, i) => v === app.env?.[i])) continue;
      await w.work.assertCurrent();
      await this.applications.update(app.id, { env });
      app.env = env;
    }
  }

  /** What the steps of this version checked in the copied data, once they are over. Only what ran on it counts. */
  noteChecked(w: DataWork, component: SnapshotComponent): void {
    const { data, work } = w;
    const { real } = data;
    const { id } = rowOf(component, work);
    const passed = new Set(
      data.runs
        .filter(
          (r) =>
            r.component === id &&
            r.kind === 'verify' &&
            r.on === 'restored' &&
            r.state === 'done' &&
            !r.closed,
        )
        .map((r) => r.step),
    );
    const { components } = work.snapshot;
    const taken = components.filter((c) =>
      real.databases.includes(rowOf(c, work).id),
    );
    const plans = new Map([[component.applicationId, data.plans[id]]]);
    for (const [source, by] of anonymizedIn(work.snapshot, plans, taken)) {
      const database = taken.find((c) => c.applicationId === source);
      const did = by.filter((c) => passed.has(c.step));
      if (!database || !did.length) continue;
      const { id: of } = rowOf(database, work);
      real.checked[of] = [...(real.checked[of] ?? []), ...did];
    }
  }

  /**
   * Every step is over: from here on its code may read the data. Null once no
   * job that held a key of the original is left. An instance that
   * changed version meanwhile may have lost the step that was counted on.
   */
  async finish(w: DataWork): Promise<string | null> {
    const { data, work } = w;
    const { real } = data;
    const bare = work.snapshot.components.filter((c) => {
      const { id } = rowOf(c, work);
      return real.databases.includes(id) && !real.checked[id]?.length;
    });
    if (bare.length && !w.instance.realData.withoutAnonymization) {
      throw new CannotGoOnError(notCovered(bare.map((c) => c.label)));
    }
    const isThere = !(await this.runner.clear(w));
    const left = await untilGone(w, 'its last jobs to go', isThere);
    if (left) return left;
    real.state = 'ready';
    data.linesFrom = new Date().toISOString();
    await w.save();
    return null;
  }

  /**
   * The keys of the original this component was allowed to read once, for the
   * step that writes its data again with the ones of the copy.
   */
  async originalsFor(
    w: DataWork,
    component: SnapshotComponent,
  ): Promise<Record<string, string>> {
    const names = isUnfinished(w.data)
      ? reencryptsFor(w.instance.realData, component)
      : [];
    if (!names.length) return {};
    const [source] = await this.assertMayRead(w, [component]);
    return Object.fromEntries(
      names.map((name) => [name, this.valueOf(source, component, name)]),
    );
  }

  /** The same question for the keys of the original it is made with, before they are written down as its own. */
  async assertMayCarry(
    instance: DataPlace,
    snapshot: StackSnapshot,
    { components }: Pick<CopyRemap, 'components'>,
  ): Promise<void> {
    const from = new Set(
      components
        .filter((c) => c.variables.some((v) => v.answer?.use === 'source'))
        .map((c) => c.source.applicationId),
    );
    await this.assertMayRead(
      { instance, work: { snapshot } },
      snapshot.components.filter((c) => from.has(c.applicationId)),
    );
  }

  /** What is asked again right before anything of the original is read. */
  private async assertMayRead(
    {
      instance,
      work,
    }: {
      instance: DataPlace;
      work: Pick<DataWork['work'], 'snapshot'>;
    },
    components: SnapshotComponent[],
  ): Promise<ApplicationEntity[]> {
    const { realData } = instance;
    if (!components.length) return [];
    const found = await this.applications.find({
      where: {
        id: In(components.map((c) => c.applicationId)),
        deletedAt: IsNull(),
        status: Not(ApplicationStatus.DELETING),
      },
    });
    const sources = components.map((c) => {
      const source = found.find((a) => a.id === c.applicationId);
      if (source) return source;
      throw new CannotGoOnError(
        `The original no longer exists in ${work.snapshot.source.name}, so its data cannot be copied.`,
        c.label,
      );
    });
    await this.person.assertMayCopy(realData, sources, targetOf(instance));
    return sources;
  }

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

  private valueOf(
    { env }: ApplicationEntity,
    { label }: SnapshotComponent,
    name: string,
  ): string {
    const v = (env ?? []).find((e) => e.name === name);
    const has = v?.value && !v.pending && !v.externalSecretRef;
    if (has) return v.secret ? this.encryption.decrypt(v.value) : v.value;
    throw new CannotGoOnError(
      `The original no longer has a value for ${name}, so its data cannot be written again with another key.`,
      label,
    );
  }
}

const isAway = (
  source: ApplicationEntity,
  { instance }: Pick<DataWork, 'instance'>,
): boolean => source.clusterId !== instance.clusterId;

/** By the application of the original, as `anonymizedIn` asks for them. */
const plansBySource = ({ data, work }: DataWork): Map<string, StepPlan> =>
  new Map(
    work.snapshot.components.map((c) => [
      c.applicationId,
      data.plans[rowOf(c, work).id],
    ]),
  );

export const notCovered = (names: string[]): string =>
  `No step of a flui.yaml is declared as anonymizing the data of ${named(names)}, and nobody confirmed that it may be used as it is.`;
