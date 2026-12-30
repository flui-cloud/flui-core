import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { isInside } from '../core/real-data-held.core';
import type { SnapshotComponent } from '../core/stack-snapshot.core';
import {
  CopyComponentsService,
  rowOf,
} from '../executor/copy-components.service';
import { CannotGoOnError } from '../executor/executor-errors';
import { InstanceStepsService } from './instance-steps.service';
import { DataWork, named } from './data-work';
import { isKeptOn } from './definitions/definitions.core';
import {
  dataOf,
  holdsData,
  NOT_WHOLE_SAVED,
  closeRun,
  savedIn,
  type InstanceData,
  type SavedData,
} from './instance-data.core';
import { InstancePauseService } from './instance-pause.service';
import { InstanceSavesService, placeOf } from './instance-saves.service';
import { InstanceVolumesService } from './instance-volumes.service';
import { RealCopyService } from './real/real-copy.service';
import { RealDataService } from './real/real-data.service';
import { StepRunnerService } from './step-runner.service';
import { untilGone } from './still-there.core';

/** What is written once the old data is gone. */
function renewedFrom(
  { data, work }: DataWork,
  generation: number,
  saved: SavedData | undefined,
  real: InstanceData['real'],
): Partial<InstanceData> {
  const { components } = work.snapshot;
  // One whose data is in memory only is set up again whatever is put back.
  const kept = new Set(
    components
      .filter((c) => isKeptOn(c, dataOf(c, work.snapshot)))
      .map((c) => rowOf(c, work).id),
  );
  const definitions = saved?.definitions.filter((r) => kept.has(r.component));
  return {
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
  };
}

/** Throws the old data away for what comes instead, once nothing holds it. */
@Injectable()
export class InstanceRenewalService {
  constructor(
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    private readonly components: CopyComponentsService,
    private readonly runner: StepRunnerService,
    private readonly pauses: InstancePauseService,
    private readonly volumes: InstanceVolumesService,
    private readonly saves: InstanceSavesService,
    private readonly real: RealDataService,
    private readonly copies: RealCopyService,
    private readonly steps: InstanceStepsService,
  ) {}

  /** Null once the old data is gone and everything is ready to start on new. */
  async renew(
    w: DataWork,
    { from, generation }: NonNullable<DataWork['wanted']['again']>,
  ): Promise<string | null> {
    const { data, work } = w;
    const { components } = work.snapshot;
    // What it was being filled with goes first: nothing after this may stop that.
    const loading = await this.endLoads(w);
    if (loading) return loading;
    const saved = from === 'saved' ? savedIn(data) : undefined;
    if (from === 'saved' && !saved) throw new CannotGoOnError(NOT_WHOLE_SAVED);
    if (saved) {
      const left = await this.saves.lookAtSaved(w, saved);
      if (left) return left;
    }
    let real = saved?.real;
    if (from === 'empty') await this.steps.plan(w, { all: true, empty: true });
    if (from === 'real') {
      await this.steps.plan(w, { all: true });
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
    Object.assign(data, renewedFrom(w, generation, saved, real));
    await w.save();
    return null;
  }

  private async endLoads(w: DataWork): Promise<string | null> {
    const { data, kubeconfig, namespace } = w;
    const loads = data.runs.filter((r) => r.kind === 'copy' && !r.closed);
    if (!loads.length) return null;
    const isThere = !(await this.copies.close(kubeconfig, namespace, data));
    const loading = await untilGone(w, 'its last jobs to go', isThere);
    if (loading) return loading;
    loads.forEach(closeRun);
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
}
