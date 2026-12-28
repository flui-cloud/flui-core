import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { load } from 'js-yaml';
import { TAR_IMAGE } from '../../../config/platform-images.config';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import {
  claimNameForVolume,
  ApplicationManifestGeneratorService,
  GeneratedManifest,
} from '../../applications/services/application-manifest-generator.service';
import { GhcrSecretRefreshService } from '../../applications/services/ghcr-secret-refresh.service';
import { applyAppManifest } from '../../applications/utils/app-manifest-scope';
import type { InitStep } from '../../applications/utils/application-init.util';
import { withInstanceRuntime } from '../../applications/utils/runtime-rules';
import type { DumpFamily } from '../../backups/services/logical-dump.util';
import { RegistryImageCopyService } from '../../flui-registry/services/registry-image-copy.service';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { ownImage } from '../core/copy-settle.core';
import type { SnapshotComponent } from '../core/stack-snapshot.core';
import { rowOf } from '../executor/copy-components.service';
import { CannotGoOnError } from '../executor/executor-errors';
import { InstanceSpaceService } from '../services/instance-space.service';
import { ComponentRepositoryService } from './component-repository.service';
import { jobsOf } from './data-holder';
import type { DataWork } from './data-work';
import {
  factsOfVolume,
  isFolder,
  toldOfVolume,
  whyNotCopiedWhole,
} from './volume-copies.core';
import {
  cpuMillicoresOf,
  formatCpu,
  formatMemory,
  memoryMiOf,
} from '../../shared/utils/resource-quantity.util';
import { DataRun, databaseCalled, withRun } from './instance-data.core';
import { InstanceJobsService } from './instance-jobs.service';
import { saidIn } from './real/engines/engine-copy';
import { copiesVolumes } from './real/engines/engines.core';
import type { Receiving } from './real/engines/volume-jobs.core';
import { RealCopyService } from './real/real-copy.service';
import { isUnfinished } from './real/real-data.core';
import { PodSpec, StepJob, aboutNetwork, secretForms } from './step-job.core';
import {
  StepFiles,
  engineOf,
  familyOf,
  loadFiles,
  runFiles,
  sqlFiles,
  verifyFiles,
} from './step-scripts.core';

const WORKLOADS = ['Deployment', 'StatefulSet'];
const CLAIM = 'PersistentVolumeClaim';
const BEFORE_IT = ['ConfigMap', 'Secret', CLAIM];
const RECEIVES = { cpu: 500, memory: 512 };

interface Resources {
  requests?: Record<string, string | number>;
}
interface Workload {
  spec: {
    template: { spec: PodSpec };
    volumeClaimTemplates?: Array<{ metadata: { name: string }; spec: object }>;
  };
}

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
type Target = Pick<StepJob, 'pod' | 'container' | 'image'> &
  Partial<Pick<StepJob, 'env' | 'small'>>;

/** Turns what has to be done to the data into one job, and what became of the job into what is recorded. */
@Injectable()
export class StepRunnerService {
  constructor(
    private readonly jobs: InstanceJobsService,
    private readonly copies: RealCopyService,
    private readonly repository: ComponentRepositoryService,
    private readonly space: InstanceSpaceService,
    private readonly generator: ApplicationManifestGeneratorService,
    private readonly pullSecrets: GhcrSecretRefreshService,
    private readonly images: RegistryImageCopyService,
    private readonly k8s: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  familyOf(app: ApplicationEntity): DumpFamily | null {
    return familyOf(engineOf(app));
  }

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
    if (state.is === 'missing') {
      if (run.state === 'starting') return false;
      run.reason = 'It is not on the cluster any more: how it ended is lost.';
    } else if (isWhole(run)) {
      if (state.is === 'done') this.readWhole(run, state.raw);
    } else {
      run.log = isCopy
        ? this.copies.howMuch(app, state.raw, secrets)
        : state.log;
    }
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
    if (state.is === 'failed') {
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
        ? { parts, receiving: () => this.receiving(w, component) }
        : undefined;
      return this.copies.jobFor(w, run, component, source, volumes);
    }
    if (whole) {
      const target = await this.besideIt(w, component);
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
        target: await this.asItself(w, component),
      };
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
    const { target, family } = await this.onDatabase(w, database, step.name);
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

  /** A tool of Flui's own, which reads every file whoever it is of, placed as the application is. */
  private async besideIt(
    w: DataWork,
    component: SnapshotComponent,
  ): Promise<Target> {
    const rendered = await this.rendered(w, rowOf(component, w.work));
    const {
      securityContext: _,
      initContainers: __,
      volumes: ___,
      ...pod
    } = podOf(rendered.find((m) => WORKLOADS.includes(m.kind)));
    return {
      pod: {
        ...pod,
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        securityContext: {
          runAsUser: 0,
          runAsGroup: 0,
          seccompProfile: { type: 'RuntimeDefault' },
        },
        containers: [
          {
            name: 'step',
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: {
                drop: ['ALL'],
                add: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID'],
              },
            },
          },
        ],
      },
      container: 'step',
      image: TAR_IMAGE,
      small: true,
    };
  }

  /**
   * What writes on the volumes of an application before it ever starts. They
   * are made now, on the server that takes it: it asks for as much as the
   * application will, so that this one has room there too.
   */
  private async receiving(
    w: DataWork,
    component: SnapshotComponent,
  ): Promise<Receiving> {
    const app = rowOf(component, w.work);
    const rendered = await this.rendered(w, app);
    const workload = load(
      rendered.find((m) => WORKLOADS.includes(m.kind)).yaml,
    ) as Workload;
    for (const { kind, yaml } of rendered) {
      if (kind !== CLAIM) continue;
      await w.work.assertCurrent();
      await applyAppManifest(this.k8s, w.kubeconfig, yaml, w.namespace);
    }
    const volumes = app.volumes ?? [];
    const claims = volumes.map((v) => claimNameForVolume(app, v));
    for (const { metadata, spec } of workload.spec.volumeClaimTemplates ?? []) {
      const at = volumes.findIndex((v) => v.name === metadata.name);
      await w.work.assertCurrent();
      await this.jobs.once(() =>
        this.k8s.createObject(w.kubeconfig, {
          apiVersion: 'v1',
          kind: CLAIM,
          metadata: {
            name: claims[at],
            namespace: w.namespace,
            labels: {
              'app.kubernetes.io/managed-by': 'flui',
              'flui-app-id': app.id,
            },
          },
          spec,
        }),
      );
    }
    const [claim] = claims;
    const made = await this.k8s.getResource(
      w.kubeconfig,
      CLAIM,
      claim,
      w.namespace,
    );
    const { pod, container } = await this.besideIt(w, component);
    const [main] = pod.containers;
    const own = podOfWorkload(workload).containers.find(
      (c) => c.name === app.slug,
    )?.resources as Resources | undefined;
    return {
      pod: {
        ...pod,
        containers: [{ ...main, resources: roomToReceive(own?.requests) }],
      },
      container,
      claims,
      folder: isFolder({ storageClass: made?.spec?.storageClassName }),
    };
  }

  /** The image that is released, exactly as the application will run it. */
  private async asItself(
    w: DataWork,
    component: SnapshotComponent,
  ): Promise<Target> {
    const app = rowOf(component, w.work);
    const version = w.versions.get(component.applicationId);
    const own = ownImage({ source: component, version }, app.id);
    if (own) await this.images.copy(own.copy, w.work.stop);
    const image = own?.ref ?? version.image.ref;
    const rendered = await this.rendered(w, {
      ...app,
      imageRef: image,
    } as ApplicationEntity);
    const workload = rendered.find((m) => WORKLOADS.includes(m.kind));
    if (workload.kind === 'StatefulSet' && app.volumes?.length) {
      throw new CannotGoOnError(
        'A command cannot be run on the volume of this component before it starts. Use `sql` or `load`.',
        component.label,
      );
    }
    for (const { kind, yaml } of rendered) {
      if (!BEFORE_IT.includes(kind)) continue;
      await w.work.assertCurrent();
      await applyAppManifest(this.k8s, w.kubeconfig, yaml, w.namespace);
    }
    return { pod: podOf(workload), container: app.slug, image };
  }

  /** The tools of the database itself, with its own credentials, over the network of the instance. */
  private async onDatabase(
    w: DataWork,
    database: SnapshotComponent,
    step?: string,
  ): Promise<{ target: Target; family: DumpFamily }> {
    const app = rowOf(database, w.work);
    const family = this.familyOf(app);
    if (!family) {
      throw new CannotGoOnError(
        `${step ? `The step "${step}" works` : 'Flui cannot work'} on it, and only PostgreSQL and MariaDB databases are supported.`,
        database.label,
      );
    }
    const rendered = await this.rendered(w, app);
    return {
      family,
      target: {
        pod: podOf(rendered.find((m) => WORKLOADS.includes(m.kind))),
        container: app.slug,
        image: app.imageRef,
        small: true,
        env: {
          FLUI_DB_HOST: `${app.slug}-svc`,
          FLUI_DB_PORT: String(app.port || family.defaultPort),
        },
      },
    };
  }

  private async rendered(
    w: DataWork,
    app: ApplicationEntity,
  ): Promise<GeneratedManifest[]> {
    const pullSecret =
      app.sourceType === ApplicationSourceType.GIT_BUILD && app.userId
        ? await this.pullSecrets.ensureSecretForApp(w.kubeconfig, app)
        : undefined;
    return this.generator.generateForDockerImage(
      await this.asItRuns(w, app),
      pullSecret,
      app.imageRef,
    );
  }

  private async asItRuns(
    w: DataWork,
    app: ApplicationEntity,
  ): Promise<ApplicationEntity> {
    if (w.held.kind === 'clone') return app;
    const { runtime } = await this.space.confirm(
      w.kubeconfig,
      w.namespace,
      w.held.id,
    );
    return withInstanceRuntime(app, runtime);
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

/** A limit under what is asked for is not taken by the cluster. */
const roomToReceive = (requests: Resources['requests'] = {}) => {
  const { cpu = 0, memory = 0 } = requests;
  return {
    requests,
    limits: {
      cpu: formatCpu(
        Math.max(RECEIVES.cpu, cpu ? cpuMillicoresOf(String(cpu)) : 0),
      ),
      memory: formatMemory(
        Math.max(RECEIVES.memory, memory ? memoryMiOf(String(memory)) : 0),
      ),
    },
  };
};

const podOfWorkload = ({ spec }: Workload): PodSpec => spec.template.spec;
const podOf = ({ yaml }: GeneratedManifest): PodSpec =>
  podOfWorkload(load(yaml) as Workload);
