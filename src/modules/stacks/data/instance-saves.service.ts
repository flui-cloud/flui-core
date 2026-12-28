import { Injectable } from '@nestjs/common';
import type { SnapshotComponent } from '../core/stack-snapshot.core';
import {
  CopyComponentsService,
  rowOf,
} from '../executor/copy-components.service';
import { CannotGoOnError } from '../executor/executor-errors';
import { DataWork, named } from './data-work';
import {
  DataRun,
  SavedData,
  closeRun,
  holdsData,
  lastOf,
  savingWords,
} from './instance-data.core';
import { statusOf } from './instance-jobs.service';
import { InstancePauseService } from './instance-pause.service';
import { InstanceVolumesService, Place } from './instance-volumes.service';
import { StepRunnerService } from './step-runner.service';
import { NotStoppedError, untilGone, waitedSince } from './still-there.core';
import {
  FROM,
  SAVED_LABEL,
  SavedVolume,
  TO,
  VolumeFacts,
  STARTED_MEANWHILE,
  expected,
  isFolder,
  isSame,
  keptSize,
  lookFiles,
  minutesStopped,
  restoreFiles,
  saveFiles,
  takenBy,
  whyNoDisk,
  whyNotBackWithin,
  whyNotWithin,
  whyTooLong,
} from './volume-copies.core';
import { isOver } from '../executor/pass';

type Asked = NonNullable<DataWork['wanted']['save']>;
type At = { kind: 'look' | 'save' | 'restore'; app: string; claim: string };
type Whole = NonNullable<Parameters<StepRunnerService['begin']>[2]>['whole'];

const NOT_SAVED = 'The data could not be saved, so nothing was changed.';

/**
 * Keeps everything on the volumes of an instance, all as it was at one moment
 * with nothing of it running, and puts it back. Each volume is kept on one of
 * its own beside it, so a save is whole or it is thrown away.
 */
@Injectable()
export class InstanceSavesService {
  constructor(
    private readonly components: CopyComponentsService,
    private readonly runner: StepRunnerService,
    private readonly pauses: InstancePauseService,
    private readonly volumes: InstanceVolumesService,
  ) {}

  /** Null once everything is saved. Nothing is stopped before it is known to fit. */
  async save(w: DataWork, asked: Asked): Promise<string | null> {
    const { data, work, held } = w;
    const { components } = work.snapshot;
    if (data.begun || data.restoring?.length) {
      throw new CannotGoOnError(`${NOT_SAVED} Not all of its data is there.`);
    }
    if (data.saving) {
      const { generation, failed } = data.saving;
      if (failed || generation !== held.generation) {
        const left = await this.undo(w);
        if (left) return left;
        if (failed && generation === held.generation) {
          throw new CannotGoOnError(failed);
        }
      }
    }
    const moving = await this.components.unsettled(work, components);
    if (moving.length) return named(moving);
    if (!data.saving) await this.begin(w);
    const { saving } = data;
    const looked = await this.each(w, saving.volumes, 'look', (v) => v.claim);
    if (looked.failed) return this.fail(w, looked.failed.reason);
    if (looked.waits) return 'its data to be measured';
    if (!saving.hasRoom) {
      const refused = await this.makeRoom(w, looked.runs);
      if (refused) return this.fail(w, refused);
    }
    const stopped = (error: Error) => {
      if (error instanceof NotStoppedError) return error;
      throw error;
    };
    const stopping = await this.pauses.stop(w, components).catch(stopped);
    if (stopping instanceof Error) return this.fail(w, stopping.message);
    if (stopping.length) return `${named(stopping)} to stop`;
    const isCopied = data.runs.some((r) => r.kind === 'save' && !r.closed);
    const before = await this.pauses
      .undisturbed(w, components, saving.volumes, isCopied)
      .catch(stopped);
    if (before instanceof Error) return this.fail(w, before.message);
    if (before.anew) return this.anew(w);
    if (before.waits) return before.waits;
    const saved = await this.each(w, saving.volumes, 'save', (v) => v.claim);
    if (saved.waits) return savingWords(data);
    // Read once more from where it is kept, as it would be put back.
    const again = saved.failed
      ? saved
      : await this.each(w, saving.volumes, 'look', (v) => v.kept);
    if (again.waits) return 'what was saved to be looked at';
    const after = await this.pauses.undisturbed(
      w,
      components,
      saving.volumes,
      true,
    );
    if (after.anew) return this.anew(w);
    if (again.failed) return this.fail(w, again.failed.reason, again.failed);
    const other = saving.volumes.findIndex(
      (_, i) => !isSame(saved.runs[i].volume, again.runs[i].volume),
    );
    if (other >= 0) {
      return this.fail(
        w,
        'What was copied is not what was there.',
        saved.runs[other],
      );
    }
    const last = data.saved;
    data.saved = {
      at: new Date().toISOString(),
      volumes: saving.volumes.map((volume, i) => {
        const { files, bytes, sum, attributes } = again.runs[i].volume;
        return {
          ...volume,
          files,
          bytes,
          sum,
          ...(attributes || data.measured?.losing.includes(volume.app)
            ? { losesAttributes: true }
            : {}),
        };
      }),
      minutes: minutesStopped(
        again.runs.map((r) => r.volume),
        'restore',
        cpuOf(w),
      ),
      versions: asked.versions,
      applied: { ...data.applied },
      definitions: data.runs.filter((r) => r.kind === 'definitions'),
      ...(data.real ? { real: data.real } : {}),
    };
    // The one before is still there, and is what this says until it is gone.
    data.saving = last && {
      generation: 0,
      volumes: [],
      ...(last.real ? { real: last.real } : {}),
    };
    data.savedFor = asked.generation;
    delete data.still;
    this.forget(w, ({ kind }) => kind === 'look');
    for (const run of data.runs) if (run.kind === 'save') closeRun(run);
    await w.save();
    return null;
  }

  /**
   * Before anything is thrown away for what was saved: it is all there, as it
   * was written, on a server that answers, and there is room for it. Null then.
   */
  async lookAtSaved(w: DataWork, saved: SavedData): Promise<string | null> {
    const place = placeOf(w);
    for (const { kept, app } of saved.volumes) {
      if ((await this.volumes.serverOf(place, kept)).isThere) continue;
      throw new CannotGoOnError(
        'What was saved of it is not there any more.',
        this.labelOf(w, app),
      );
    }
    const looked = await this.each(w, saved.volumes, 'look', (v) => v.kept);
    if (looked.failed) {
      throw new CannotGoOnError(
        `What was saved could not be read. ${looked.failed.reason}`,
        looked.failed.label,
      );
    }
    if (looked.waits) return 'what was saved to be looked at';
    const facts = looked.runs.map((run) => run.volume);
    for (const [i, volume] of saved.volumes.entries()) {
      if (isSame(facts[i], volume)) continue;
      throw new CannotGoOnError(
        'What was saved of it is not as it was when it was saved.',
        this.labelOf(w, volume.app),
      );
    }
    const full = whyNoDisk(
      saved.volumes.map((volume, i) => ({
        volume,
        needs: Math.max(facts[i].fills, facts[i].blocks) - facts[i].there,
        free: facts[i].free,
      })),
    );
    const over = whyNotBackWithin(w.instance.ceiling, saved.volumes);
    if (over) throw new CannotGoOnError(over);
    if (full) {
      throw new CannotGoOnError(`There is no room to put it back. ${full}`);
    }
    return null;
  }

  /** Null once every volume has what was saved of it. Nothing runs before, nor meanwhile. */
  async putBack(w: DataWork): Promise<string | null> {
    const { data } = w;
    const { components } = w.work.snapshot;
    const stopping = await this.pauses.stop(w, components);
    if (stopping.length) return `${named(stopping)} to stop`;
    const anew = async () => {
      if (!this.pauses.mayBeginAnew(w)) {
        throw new CannotGoOnError(STARTED_MEANWHILE);
      }
      this.forget(w, ({ kind }) => kind === 'restore');
      await w.save();
      return 'all of it to stop once more';
    };
    const isCopied = data.runs.some((r) => r.kind === 'restore' && !r.closed);
    const undisturbed = (copied: boolean) =>
      this.pauses.undisturbed(w, components, data.saved.volumes, copied);
    const before = await undisturbed(isCopied);
    if (before.anew) return anew();
    if (before.waits) return before.waits;
    const volumes = data.saved.volumes.filter((v) =>
      data.restoring.includes(v.claim),
    );
    const place = placeOf(w);
    for (const volume of volumes) {
      const { claim: name, size, labels } = volume;
      await this.volumes.make(place, volume, { name, size, labels });
    }
    const back = await this.each(w, volumes, 'restore', (v) => v.claim);
    if (back.waits || back.failed) return 'the saved data to be put back';
    if ((await undisturbed(true)).anew) return anew();
    delete data.restoring;
    delete data.begun;
    delete data.still;
    for (const run of data.runs) if (run.kind === 'restore') closeRun(run);
    await w.save();
    return null;
  }

  /** What an earlier save left goes once all of it runs. Null when there is none, or when it does not go: then it stays declared. */
  async tidy(w: DataWork): Promise<string | null> {
    if (!w.data.saving) return null;
    const what = 'what was saved before to be removed';
    const isThere = !(await this.drop(w));
    if (isOver(await waitedSince(w, what, isThere))) return null;
    if (isThere) return what;
    delete w.data.saving;
    await w.save();
    return null;
  }

  private async begin(w: DataWork): Promise<void> {
    const { data, work, held } = w;
    const volumes: SavedVolume[] = [];
    for (const component of work.snapshot.components.filter(holdsData)) {
      const app = rowOf(component, work);
      const own = await this.volumes.runningOn(placeOf(w), app);
      if (!own.length) {
        throw new CannotGoOnError(
          `${NOT_SAVED} Its volume is not there.`,
          component.label,
        );
      }
      volumes.push(...own);
    }
    if (!volumes.length) {
      throw new CannotGoOnError(
        `${NOT_SAVED} Nothing of it keeps data on a volume.`,
      );
    }
    data.saving = {
      generation: held.generation,
      volumes: volumes.map((v, i) => ({
        ...v,
        kept: `flui-saved-${held.generation}-v${i + 1}`,
      })),
      // Said before the first of it is written.
      ...(data.real ? { real: data.real } : {}),
    };
    await w.save();
  }

  /** Why there is none, or null once the volumes to keep it on are made. */
  private async makeRoom(w: DataWork, runs: DataRun[]): Promise<string | null> {
    const { saving, saved } = w.data;
    const facts: VolumeFacts[] = [];
    for (const [i, volume] of saving.volumes.entries()) {
      const found = runs[i].volume;
      volume.takes = takenBy(found);
      facts.push(found);
    }
    const minutes = minutesStopped(facts, 'save', cpuOf(w));
    const losing = saving.volumes.filter((_, i) => facts[i].attributes);
    w.data.measured = { minutes, losing: losing.map((v) => v.app) };
    await w.save();
    const tooLong = whyTooLong(minutes);
    if (tooLong) return tooLong;
    const place = placeOf(w);
    const used =
      facts.reduce((sum, f) => sum + f.blocks, 0) +
      (saved?.volumes ?? []).reduce((sum, v) => sum + (v.takes ?? 0), 0);
    const refused =
      whyNoDisk(
        saving.volumes.map((volume, i) => ({
          volume,
          needs: volume.takes,
          free: facts[i].free,
        })),
      ) ??
      whyNotWithin(
        w.instance.ceiling,
        await this.volumes.all(place),
        used,
        saving.volumes,
      );
    if (refused) return `There is no room for it. ${refused}`;
    try {
      for (const volume of saving.volumes) {
        await this.volumes.make(place, volume, {
          name: volume.kept,
          size: keptSize(volume),
          labels: { [SAVED_LABEL]: String(saving.generation) },
        });
      }
    } catch (error) {
      if (statusOf(error) !== 403) throw error;
      return 'There is no room for it within what the volumes of this temporary instance may ask for.';
    }
    saving.hasRoom = true;
    await w.save();
    return null;
  }

  private async fail(
    w: DataWork,
    reason: string,
    run?: DataRun,
  ): Promise<string> {
    const { saving } = w.data;
    saving.failed = `${NOT_SAVED} ${run ? `"${run.label}": ` : ''}${reason}`;
    await w.save();
    return (await this.undo(w)) ?? this.failed(saving.failed);
  }

  /** Something ran while it was copied, so what was copied is not of one moment. */
  private async anew(w: DataWork): Promise<string> {
    if (!this.pauses.mayBeginAnew(w)) return this.fail(w, STARTED_MEANWHILE);
    const kept = w.data.saving.volumes.map((v) => v.kept);
    this.forget(w, (r) => r.kind === 'save' || kept.includes(r.step));
    await w.save();
    return 'all of it to stop once more';
  }

  /** What is history stays. */
  private forget({ data }: DataWork, which: (run: DataRun) => boolean): void {
    data.runs = data.runs.filter((r) => r.closed || !which(r));
  }

  private failed(why: string): never {
    throw new CannotGoOnError(why);
  }

  /** All that was stopped for a save that did not come about starts first, and then what there is of it goes. */
  private async undo(w: DataWork): Promise<string | null> {
    const { data } = w;
    const { failed } = data.saving;
    await this.pauses.startAgain(w);
    try {
      const left = await untilGone(
        w,
        'what was saved before to be removed',
        !(await this.drop(w)),
      );
      if (left) return left;
    } catch (error) {
      if (!failed || !(error instanceof CannotGoOnError)) throw error;
      throw new CannotGoOnError(
        `${failed} What was copied by then could not be removed yet: it goes with the next one, or with this temporary instance.`,
      );
    }
    this.forget(w, ({ kind }) => kind === 'look' || kind === 'save');
    delete data.saving;
    delete data.still;
    await w.save();
    return null;
  }

  /** True once only the save that is whole is there. The jobs go first: they hold the volumes they used. */
  private async drop(w: DataWork): Promise<boolean> {
    const jobsAreGone = await this.runner.clear(w);
    return !(await this.volumes.dropKept(placeOf(w), w.data)) && jobsAreGone;
  }

  /**
   * One at a time, in order: the jobs of one kind over these volumes. `waits`
   * while one goes on; `failed` is one that did not come about for what is
   * wanted now.
   */
  private async each(
    w: DataWork,
    volumes: SavedVolume[],
    kind: At['kind'],
    nameOf: (volume: SavedVolume) => string,
  ): Promise<{ runs: DataRun[]; waits?: true; failed?: DataRun }> {
    const runs: DataRun[] = [];
    for (const volume of volumes) {
      const step = nameOf(volume);
      const last = lastOf(w.data, { kind, component: volume.app }, step);
      // What was seen for an earlier request says nothing of now.
      const isOld =
        kind === 'look' && last && last.generation !== w.held.generation;
      const run = isOld ? undefined : last;
      if (isOld) w.data.runs = w.data.runs.filter((r) => r !== last);
      if (run?.state === 'done') {
        runs.push(run);
        continue;
      }
      if (run?.state === 'failed' && run.generation === w.held.generation) {
        return { runs, failed: run };
      }
      const whole = await this.wholeFor(w, kind, volume, step);
      if (run?.state === 'starting')
        await this.runner.resume(w, run, { whole });
      else {
        await this.runner.begin(
          w,
          {
            kind,
            component: volume.app,
            step,
            on: null,
            digest: null,
            ...(kind === 'restore' ? { repeatable: true } : {}),
          },
          { whole },
        );
      }
      return { runs, waits: true };
    }
    return { runs };
  }

  private async wholeFor(
    w: DataWork,
    kind: At['kind'],
    volume: SavedVolume,
    step: string,
  ): Promise<Whole> {
    const { claim, kept } = volume;
    const env = { FLUI_FOLDER: isFolder(volume) ? 'yes' : 'no' };
    // Nothing of it runs meanwhile, so it may take what that had.
    const cpu = `${cpuOf(w)}m`;
    const read = (name: string) => ({ claim: name, at: FROM, readOnly: true });
    if (kind === 'save') {
      return {
        files: saveFiles(),
        env,
        cpu,
        mounts: [read(claim), { claim: kept, at: TO }],
      };
    }
    if (kind === 'restore') {
      return {
        files: restoreFiles(),
        env: { ...env, FLUI_EXPECTED: expected(volume), FLUI_SUM: volume.sum },
        cpu,
        mounts: [read(kept), { claim, at: TO }],
      };
    }
    const looks = { files: lookFiles(), env };
    if (step === claim) {
      return {
        ...looks,
        mounts: [read(claim)],
        on: await this.pauses.serverOf(
          w,
          rowOf(this.componentOf(w, volume.app), w.work),
        ),
      };
    }
    // What goes to make room for it, where both can be seen from one place.
    const place = placeOf(w);
    const [of, now] = [
      await this.volumes.serverOf(place, kept),
      await this.volumes.serverOf(place, claim),
    ];
    const isBeside = now.isThere && !!now.server && now.server === of.server;
    return {
      ...looks,
      env: { ...env, FLUI_WHOLE: 'yes' },
      // While it is saved all of it is stopped. Before it is put back it is not.
      ...(w.data.saving?.generation ? { cpu } : {}),
      mounts: [
        read(kept),
        ...(isBeside && isFolder(volume)
          ? [{ claim, at: TO, readOnly: true }]
          : []),
      ],
    };
  }

  private componentOf(w: DataWork, id: string): SnapshotComponent {
    return w.work.snapshot.components.find((c) => rowOf(c, w.work).id === id);
  }

  private labelOf(w: DataWork, id: string): string {
    return this.componentOf(w, id).label;
  }
}

const cpuOf = ({ instance }: DataWork): number =>
  Math.min(1000, instance.ceiling?.cpuMillicores ?? 1000);

export const placeOf = (w: DataWork): Place => ({
  owns: w.held.owns,
  namespace: w.namespace,
  kubeconfig: w.kubeconfig,
  assertCurrent: w.work.assertCurrent,
});
