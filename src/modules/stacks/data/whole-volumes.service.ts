import { Injectable } from '@nestjs/common';
import type { SnapshotComponent } from '../core/stack-snapshot.core';
import { rowOf } from '../executor/copy-components.service';
import { DataWork } from './data-work';
import { DataRun, lastOf } from './instance-data.core';
import { InstancePauseService } from './instance-pause.service';
import { InstanceVolumesService, Place } from './instance-volumes.service';
import { StepRunnerService } from './step-runner.service';
import {
  FROM,
  SavedVolume,
  TO,
  expected,
  isFolder,
  lookFiles,
  restoreFiles,
  saveFiles,
} from './volume-copies.core';

type At = { kind: 'look' | 'save' | 'restore'; app: string; claim: string };

type Whole = NonNullable<Parameters<StepRunnerService['begin']>[2]>['whole'];

/** The jobs that look at whole volumes, keep them and put them back, one at a time. */
@Injectable()
export class WholeVolumesService {
  constructor(
    private readonly runner: StepRunnerService,
    private readonly pauses: InstancePauseService,
    private readonly volumes: InstanceVolumesService,
  ) {}

  /**
   * One at a time, in order: the jobs of one kind over these volumes. `waits`
   * while one goes on; `failed` is one that did not come about for what is
   * wanted now.
   */
  async each(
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
      await this.start(w, { kind, volume, step }, run);
      return { runs, waits: true };
    }
    return { runs };
  }

  private async start(
    w: DataWork,
    at: { kind: At['kind']; volume: SavedVolume; step: string },
    run: DataRun | undefined,
  ): Promise<void> {
    const { kind, volume, step } = at;
    const whole = await this.wholeFor(w, kind, volume, step);
    if (run?.state === 'starting') await this.runner.resume(w, run, { whole });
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
          rowOf(componentOf(w, volume.app), w.work),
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
}

export const cpuOf = ({ instance }: DataWork): number =>
  Math.min(1000, instance.ceiling?.cpuMillicores ?? 1000);

export const placeOf = (w: DataWork): Place => ({
  owns: w.held.owns,
  namespace: w.namespace,
  kubeconfig: w.kubeconfig,
  assertCurrent: w.work.assertCurrent,
});

export const componentOf = (w: DataWork, id: string): SnapshotComponent =>
  w.work.snapshot.components.find((c) => rowOf(c, w.work).id === id);
