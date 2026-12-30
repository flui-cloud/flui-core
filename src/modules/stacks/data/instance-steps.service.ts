import { Injectable } from '@nestjs/common';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import type { SnapshotComponent } from '../core/stack-snapshot.core';
import {
  CopyComponentsService,
  rowOf,
} from '../executor/copy-components.service';
import { CannotGoOnError, StepFailedError } from '../executor/executor-errors';
import { whatFailed, whatHappened } from './run-words.core';
import {
  toRun,
  usersOf,
  occasionOf,
  databasesOf,
  isDatastore,
} from './steps-to-run.core';
import { DataWork, digestOf } from './data-work';
import {
  DataRun,
  InstanceData,
  StepNext,
  doubtIn,
  closeRun,
  nextOf,
  whyNoCommand,
} from './instance-data.core';
import { InstancePauseService } from './instance-pause.service';
import { isUnfinished } from './real/real-data.core';
import { RealDataService } from './real/real-data.service';
import { StepPlansService } from './step-plans.service';
import { StepRunnerService } from './step-runner.service';
import { NotStoppedError } from './still-there.core';

/** One step, for the version of one component. */
interface StepTurn {
  component: SnapshotComponent;
  at: Parameters<typeof nextOf>[1];
  /** It runs beside the version before, which goes on. */
  kept: boolean;
}

/** A database this component needs before its steps, which does not run yet. */
const isNotUp = (
  w: DataWork,
  component: SnapshotComponent,
  database: SnapshotComponent,
): boolean =>
  database !== component &&
  (!isUnfinished(w.data) || isDatastore(w, database)) &&
  rowOf(database, w.work).status !== ApplicationStatus.RUNNING;

/** Runs the steps of each version on its data, and says why one may not go on. */
@Injectable()
export class InstanceStepsService {
  constructor(
    private readonly components: CopyComponentsService,
    private readonly plans: StepPlansService,
    private readonly runner: StepRunnerService,
    private readonly pauses: InstancePauseService,
    private readonly real: RealDataService,
  ) {}

  /** True once every step of this version is over and its release may begin. */
  async areOver(
    w: DataWork,
    component: SnapshotComponent,
    app: ApplicationEntity,
  ): Promise<boolean> {
    const { data } = w;
    const digest = digestOf(w, component);
    const databases = databasesOf(w, component);
    const steps = toRun(w, component);
    if (steps.length && databases.some((d) => isNotUp(w, component, d))) {
      return false;
    }
    const users = [...new Set([...usersOf(w, databases), component])];
    for (const step of steps) {
      const on = occasionOf(w, component, step);
      const at = { component: app.id, step, on, digest };
      const next = nextOf(data, at);
      if (next.do === 'done') continue;
      const kept = on === 'update' && step.onFailure === 'keep';
      const turn = { component, at, kept };
      if (
        on === 'update' &&
        !(await this.isStillFor(w, turn, users, databases))
      ) {
        return false;
      }
      await this.start(w, turn, next);
      return false;
    }
    if (isUnfinished(data)) this.real.noteChecked(w, component);
    data.applied[app.id] = digest;
    this.close(data, (r) => r.component === app.id && r.on !== null);
    await w.save();
    return true;
  }

  /** Whatever uses the data is stopped for it, unless it is `kept`, and the databases it goes through answer nobody else. */
  private async isStillFor(
    w: DataWork,
    { component: { label }, at, kept }: StepTurn,
    users: SnapshotComponent[],
    databases: SnapshotComponent[],
  ): Promise<boolean> {
    // One that is still starting may be changing the data by itself.
    if ((await this.components.unsettled(w.work, users)).length) return false;
    try {
      if (!kept && (await this.pauses.stop(w, users)).length) return false;
      const serving = databases.filter((d) => !users.includes(d));
      return !(await this.pauses.quiet(w, serving)).length;
    } catch (error) {
      if (!(error instanceof NotStoppedError)) throw error;
      const { component, on } = at;
      throw await this.notBegun(w, { component, on, label }, error);
    }
  }

  private async start(
    w: DataWork,
    { component: { label }, at, kept }: StepTurn,
    next: Exclude<StepNext, { do: 'done' }>,
  ): Promise<void> {
    const { step } = at;
    const run = {
      kind: next.do === 'start' ? next.kind : next.run.kind,
      ...at,
      step: step.name,
      ...(step.required === false ? { optional: true } : {}),
      ...(step.repeatable ? { repeatable: true } : {}),
      ...(kept && !(at.component in w.data.paused) ? { kept } : {}),
    };
    try {
      await (next.do === 'resume'
        ? this.runner.resume(w, next.run, { step })
        : this.runner.begin(w, run, { step }));
    } catch (error) {
      throw await this.notBegun(w, { ...run, label }, error);
    }
  }

  /** The steps of every version about to be released, read once for each. `empty`: all of them will start on new data. */
  async plan(w: DataWork, { all = false, empty = false } = {}): Promise<void> {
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
    // Read ahead, for data that is not there yet: which of them run is not known.
    if (all && !empty) return;
    // Before anything is released, saved, stopped or thrown away for what could not go on.
    for (const component of work.snapshot.components) {
      const app = rowOf(component, work);
      const steps = empty
        ? data.plans[app.id].steps.filter((s) => s.on.includes('empty'))
        : toRun(w, component);
      const why = whyNoCommand(app, steps);
      if (why) throw new CannotGoOnError(why, component.label);
    }
  }

  async assertCertain(w: DataWork): Promise<void> {
    const { data, held, wanted } = w;
    const run = doubtIn(data, {
      generation: held.generation,
      checked: wanted.checked,
      runsAgain: (r) => {
        if (r.kind === 'restore') return !!data.restoring?.includes(r.step);
        const component = w.work.snapshot.components.find(
          (c) => rowOf(c, w.work).id === r.component,
        );
        return toRun(w, component).some(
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
    const why = error.message.replace(`"${label}": `, '');
    return new StepFailedError(
      label,
      `${why} A step before it changed the data already, so the version before is not started again. Try again and confirm that the data is good, create the data again, or remove this temporary instance.`,
    );
  }

  private close(data: InstanceData, which: (run: DataRun) => boolean): void {
    for (const run of data.runs) if (which(run)) closeRun(run);
  }
}
