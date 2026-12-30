import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { ApplicationStatus } from '../../../applications/enums/application-status.enum';
import { ClusterEntity } from '../../../infrastructure/clusters/entities/cluster.entity';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import type { CopyRemap } from '../../core/copy-remap.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../../core/stack-snapshot.core';
import { rowOf } from '../../executor/copy-components.service';
import { CannotGoOnError } from '../../executor/executor-errors';
import { newCopySpace } from '../../core/instance-space.manifest';
import { DataPlace, targetOf } from '../data-holder';
import { DataWork, named } from '../data-work';
import { DataRun, StepPlan, closeRun, lastOf } from '../instance-data.core';
import { StepRunnerService } from '../step-runner.service';
import { said } from '../run-words.core';
import { untilGone } from '../still-there.core';
import type { ChosenBackup } from '../restored/restored-data.service';
import { CopiedSettingsService } from './copied-settings.service';
import { AskingPersonService } from './asking-person.service';
import { BackupDataService } from './backup-data.service';
import { ONLY_BACKUPS_TRAVEL, asRecorded, takenIn } from './data-choice.core';
import { anonymizedIn, copiesVolumes, uncovered } from './engines/engines.core';
import { FreshBackupsService } from './fresh-backups.service';
import { isWhole } from './original-stop.core';
import { OriginalStopService } from './original-stop.service';
import { RealCopyService } from './real-copy.service';
import {
  RealDataState,
  RecordedChoice,
  backupOf,
  isUnfinished,
  reencryptsFor,
} from './real-data.core';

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
    private readonly encryption: EncryptionService,
    private readonly backups: BackupDataService,
    private readonly fresh: FreshBackupsService,
    private readonly stops: OriginalStopService,
    private readonly settings: CopiedSettingsService,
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
    const { data } = w;
    const { snapshot } = w.work;
    const databases = takenIn(
      snapshot,
      asRecorded(snapshot, w.instance.realData.databases),
    );
    if (data.said?.generation !== generation)
      data.said = { generation, of: {} };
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
        { said: data.said.of, isNew: isFresh(choiceOf(w, database)) },
      );
    }
    await w.save();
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
      await this.settings.giveKeys(w, database);
      await this.settings.giveConnection(w, database);
      await this.settings.giveAddresses(w);
      closeRun(run);
      real.copied.push(id);
      if (run.later) real.later = [...(real.later ?? []), id];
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
      ...(copiesVolumes(source)
        ? { parts: await this.settings.partsOf(w) }
        : {}),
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
    component: SnapshotComponent,
  ): ChosenBackup | null {
    const { label } = component;
    const { generation } = instance.realData;
    const choice = choiceOf({ instance }, component);
    if (!isFresh(choice)) return backupOf(choice);
    const { chosen } =
      (data.fresh?.generation === generation && data.fresh.of[label]) || {};
    if (chosen) return chosen;
    throw new CannotGoOnError(
      'The new backup it was to come from is not known any more. Ask for its data again.',
      label,
    );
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
    const settings = await this.setLast(w);
    if (settings) return settings;
    const isThere = !(await this.runner.clear(w));
    const left = await untilGone(w, 'its last jobs to go', isThere);
    if (left) return left;
    real.state = 'ready';
    data.linesFrom = new Date().toISOString();
    await w.save();
    return null;
  }

  /** What the original sets for its roles and its databases, on each that was filled from it. */
  private async setLast(w: DataWork): Promise<string | null> {
    const { real } = w.data;
    for (const id of real.later ?? []) {
      const run = lastOf(w.data, { kind: 'settings', component: id });
      if (!run) {
        const wanted = { step: 'settings', on: null, digest: null };
        await this.runner.begin(w, {
          ...wanted,
          kind: 'settings',
          component: id,
        });
      } else if (run.state === 'starting') {
        await this.runner.resume(w, run);
      } else {
        closeRun(run);
        if (run.state === 'done') {
          real.later = real.later.filter((other) => other !== id);
        }
        await w.save();
        if (run.state === 'done') continue;
        throw new CannotGoOnError(
          `What the original sets for its roles and its database could not be set on the copy. ${run.reason ?? ''} Ask again.`,
          run.label,
        );
      }
      return said(
        run ?? lastOf(w.data, { kind: 'settings', component: id }),
        w.data,
      );
    }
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

const isFresh = (choice?: RecordedChoice): boolean =>
  !!choice?.fresh && choice.use !== 'empty';

const choiceOf = (
  { instance }: Pick<DataWork, 'instance'>,
  { label }: SnapshotComponent,
): RecordedChoice | undefined =>
  instance.realData.databases?.find((c) => c.component === label);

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
