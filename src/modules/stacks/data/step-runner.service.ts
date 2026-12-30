import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import type { InitStep } from '../../applications/utils/application-init.util';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import type { SnapshotComponent } from '../core/stack-snapshot.core';
import { rowOf } from '../executor/copy-components.service';
import { CannotGoOnError } from '../executor/executor-errors';
import { StepTargetsService, type Target } from './step-targets.service';
import { ComponentRepositoryService } from './component-repository.service';
import { jobsOf } from './data-holder';
import type { DataWork } from './data-work';
import {
  factsOfVolume,
  toldOfVolume,
  whyNotCopiedWhole,
} from './volume-copies.core';
import { DataRun, databaseCalled, withRun } from './instance-data.core';
import { InstanceJobsService, type JobState } from './instance-jobs.service';
import { saidIn } from './real/engines/engine-copy';
import { copiesVolumes } from './real/engines/engines.core';
import { settingsFiles } from './real/later-settings.core';
import { RealCopyService } from './real/real-copy.service';
import { isUnfinished } from './real/real-data.core';
import { StepJob, aboutNetwork, secretForms } from './step-job.core';
import {
  StepFiles,
  loadFiles,
  runFiles,
  sqlFiles,
  verifyFiles,
} from './step-scripts.core';

type NewRun = Omit<
  DataRun,
  'id' | 'state' | 'generation' | 'startedAt' | 'label'
>;

/** What it is made from, besides what is recorded of it. */
interface From {
  step?: InitStep;
  /** What is copied. */
  source?: ApplicationEntity;
  /** Every application of the original, for one whose volumes are copied. */
  parts?: ApplicationEntity[];
  /** The volumes it reads and writes whole. */
  whole?: Pick<StepJob, 'files' | 'mounts' | 'on' | 'env' | 'cpu'>;
}

/** Turns what has to be done to the data into one job, and what became of the job into what is recorded. */
@Injectable()
export class StepRunnerService {
  constructor(
    private readonly jobs: InstanceJobsService,
    private readonly copies: RealCopyService,
    private readonly repository: ComponentRepositoryService,
    private readonly targets: StepTargetsService,
    private readonly encryption: EncryptionService,
  ) {}

  /** Everything that may refuse comes before the run is recorded, and the record before the job. */
  async begin(w: DataWork, wanted: NewRun, from: From = {}): Promise<void> {
    const run = this.newRun(w, wanted);
    const job = await this.jobFor(w, run, from);
    if (job.receiver) run.receives = true;
    await this.keep(w, run);
    await this.start(w, run, job);
  }

  /** One that somebody else starts, written down before they do. */
  async record(w: DataWork, wanted: NewRun): Promise<DataRun> {
    const run = this.newRun(w, wanted);
    await this.keep(w, run);
    return run;
  }

  private newRun(w: DataWork, wanted: NewRun): DataRun {
    return {
      ...wanted,
      id: randomBytes(5).toString('hex'),
      label: this.componentOf(w, wanted.component).label,
      generation: w.held.generation,
      state: 'starting',
      startedAt: new Date().toISOString(),
      ...(isUnfinished(w.data) ? { raw: true } : {}),
    };
  }

  private async keep(w: DataWork, run: DataRun): Promise<void> {
    w.data.runs = withRun(w.data.runs, run);
    await w.save();
  }

  /** One recorded by a worker that ended before it could say whether its job was made. */
  async resume(w: DataWork, run: DataRun, from: From = {}): Promise<void> {
    await this.start(w, run, await this.jobFor(w, run, from));
  }

  /** What became of it. True while it goes on. */
  async follow(w: DataWork, run: DataRun): Promise<boolean> {
    const place = run.place ?? w.namespace;
    const app = rowOf(this.componentOf(w, run.component), w.work);
    const secrets = await this.secretsOf(w, run);
    const isCopy = run.kind === 'copy';
    const state = await this.jobs.stateOf(w.kubeconfig, place, run, secrets, {
      mustAnswer: isWhole(run) || isCopy,
    });
    if (state.is === 'missing' && run.state === 'starting') return false;
    this.noteOutput(run, app, state, secrets);
    if (state.is === 'going') {
      if (
        run.state === 'starting' &&
        !(await this.jobs.hasFiles(w.kubeconfig, place, run))
      ) {
        return false;
      }
      run.state = 'running';
      if (run.receives && saidIn(state.raw, 'FIRST') === 'yes')
        run.waits = true;
      await w.save();
      return true;
    }
    if (state.is === 'failed') this.noteFailure(w, run, app, state);
    if (isCopy && state.is === 'done' && saidIn(state.raw, 'LATER')) {
      run.later = true;
    }
    run.reason = run.reason?.replace('this temporary instance', w.held.called);
    const unwanted =
      state.is === 'done' && isCopy
        ? this.copies.whyNotKept(app, state.raw, w.held)
        : null;
    if (unwanted) run.reason = unwanted;
    // One that did not say what is there now proves nothing.
    const isDone =
      state.is === 'done' && !unwanted && (!isWhole(run) || !!run.volume);
    run.state = isDone ? 'done' : 'failed';
    run.endedAt = new Date().toISOString();
    await w.save();
    await this.jobs
      .forgetFiles(w.kubeconfig, place, run)
      .catch(() => undefined);
    return false;
  }

  private noteOutput(
    run: DataRun,
    app: ApplicationEntity,
    state: JobState,
    secrets: string[],
  ): void {
    if (state.is === 'missing') {
      run.reason = 'It is not on the cluster any more: how it ended is lost.';
    } else if (isWhole(run)) {
      if (state.is === 'done') this.readWhole(run, state.raw);
    } else {
      run.log =
        run.kind === 'copy'
          ? this.copies.howMuch(app, state.raw, secrets)
          : state.log;
    }
  }

  private noteFailure(
    w: DataWork,
    run: DataRun,
    app: ApplicationEntity,
    state: Extract<JobState, { is: 'failed' }>,
  ): void {
    const { steps = [] } = w.data.plans[run.component] ?? {};
    const command =
      run.kind === 'step' && steps.find((s) => s.name === run.step)?.run;
    if (run.kind === 'copy') {
      run.reason = this.copies.whyNot(app, state.log, state.reason);
    } else if (isWhole(run)) {
      run.reason = whyNotCopiedWhole(state.raw, state.reason);
    } else {
      run.reason = command
        ? aboutNetwork(state.log, state.reason)
        : state.reason;
    }
    if (state.untouched) run.untouched = true;
  }

  private readWhole(run: DataRun, said: string): void {
    const volume = factsOfVolume(run.kind as 'look', said);
    if (volume) {
      run.volume = volume;
      run.log = toldOfVolume(volume);
    } else {
      run.reason = 'It ended, and what it did is not known.';
    }
  }

  clear(w: DataWork): Promise<boolean> {
    return this.jobs.clear(w.kubeconfig, w.namespace, jobsOf(w.held));
  }

  private async start(w: DataWork, run: DataRun, job: StepJob): Promise<void> {
    if (run.kind === 'copy') {
      const database = rowOf(this.componentOf(w, run.component), w.work);
      await this.copies.open(w, run, database);
    }
    if (job.receiver) {
      await this.jobs.start(w.kubeconfig, job.receiver, w.work.assertCurrent);
    }
    await this.jobs.start(w.kubeconfig, job, w.work.assertCurrent);
    run.state = 'running';
    await w.save();
  }

  private async jobFor(
    w: DataWork,
    run: DataRun,
    { step, source, whole, parts }: From,
  ): Promise<StepJob> {
    await w.work.beforeRelease();
    const component = this.componentOf(w, run.component);
    if (run.kind === 'copy') {
      const volumes = copiesVolumes(source)
        ? { parts, receiving: () => this.targets.receiving(w, component) }
        : undefined;
      return this.copies.jobFor(w, run, component, source, volumes);
    }
    if (whole) {
      const target = await this.targets.besideIt(w, component);
      return { run, namespace: w.namespace, ...target, ...whole };
    }
    const { files, target } = await this.whatFor(w, run, component, step);
    const job = {
      run,
      namespace: w.namespace,
      files,
      ...target,
      ...(w.held.kind === 'clone' ? { clone: w.held.id } : {}),
    };
    if (this.jobs.tooBig(job)) {
      throw new CannotGoOnError(
        `The step "${run.step}" is too big: with its file it may have 900 KB. Compress sample data with gzip, or load it with a command of the application.`,
        component.label,
      );
    }
    return job;
  }

  private async whatFor(
    w: DataWork,
    run: DataRun,
    component: SnapshotComponent,
    step?: InitStep,
  ): Promise<{ files: StepFiles; target: Target }> {
    const app = rowOf(component, w.work);
    if (run.kind === 'step' && step.run) {
      return {
        files: runFiles(
          step.run,
          run.on === 'restored' ? await w.originals(component) : {},
        ),
        target: await this.targets.asItself(w, component, step),
      };
    }
    if (run.kind === 'settings') {
      const { family, target } = await this.targets.onDatabase(w, component);
      return { files: settingsFiles(family), target };
    }
    const file = run.kind === 'step' ? (step.sql ?? step.load) : null;
    const service = file?.service ?? step.verify.service ?? serviceOf(step);
    const database = databaseCalled(service, component, w.work.snapshot);
    if (!database) {
      throw new CannotGoOnError(
        `The step "${step.name}" works on "${service}", which is not a database of this stack.`,
        component.label,
      );
    }
    const { target, family } = await this.targets.onDatabase(
      w,
      database,
      step.name,
    );
    if (!file) return { files: verifyFiles(family, step.verify), target };
    const content = await this.repository.file(
      app,
      w.data.plans[app.id],
      file.file,
      component,
    );
    return {
      files: (step.sql ? sqlFiles : loadFiles)(family, content),
      target,
    };
  }

  private componentOf(w: DataWork, id: string): SnapshotComponent {
    return w.work.snapshot.components.find((c) => rowOf(c, w.work).id === id);
  }

  private async secretsOf(w: DataWork, run: DataRun): Promise<string[]> {
    const originals =
      run.on === 'restored'
        ? await w.originals(this.componentOf(w, run.component))
        : {};
    return secretForms([
      ...Object.values(originals),
      ...w.work.rows.applications.flatMap((app) =>
        (app.env ?? [])
          .filter((v) => v.secret && v.value)
          .map((v) => this.encryption.decrypt(v.value)),
      ),
    ]);
  }
}

/** One that works on a whole volume, whatever is on it. */
const isWhole = ({ kind }: DataRun): boolean =>
  ['look', 'save', 'restore'].includes(kind);

const serviceOf = (step: InitStep): string =>
  (step.sql ?? step.load)?.service ?? '';
