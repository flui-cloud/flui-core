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
import {
  cpuMillicoresOf,
  formatCpu,
  formatMemory,
  memoryMiOf,
} from '../../shared/utils/resource-quantity.util';
import { ownImage } from '../core/copy-settle.core';
import type { SnapshotComponent } from '../core/stack-snapshot.core';
import { rowOf } from '../executor/copy-components.service';
import { CannotGoOnError } from '../executor/executor-errors';
import { InstanceSpaceService } from '../services/instance-space.service';
import type { DataWork } from './data-work';
import { isFolder } from './volume-copies.core';
import { whyNoCommand } from './instance-data.core';
import { InstanceJobsService } from './instance-jobs.service';
import type { Receiving } from './real/engines/volume-jobs.core';
import { PodSpec, StepJob } from './step-job.core';
import { engineOf, familyOf } from './step-scripts.core';

const WORKLOADS = new Set(['Deployment', 'StatefulSet']);

const CLAIM = 'PersistentVolumeClaim';

const BEFORE_IT = new Set(['ConfigMap', 'Secret', CLAIM]);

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

export type Target = Pick<StepJob, 'pod' | 'container' | 'image'> &
  Partial<Pick<StepJob, 'env' | 'small'>>;

/** The pod each kind of job runs in, made from what the application itself would run. */
@Injectable()
export class StepTargetsService {
  constructor(
    private readonly jobs: InstanceJobsService,
    private readonly space: InstanceSpaceService,
    private readonly generator: ApplicationManifestGeneratorService,
    private readonly pullSecrets: GhcrSecretRefreshService,
    private readonly images: RegistryImageCopyService,
    private readonly k8s: KubernetesService,
  ) {}

  /** A tool of Flui's own, which reads every file whoever it is of, placed as the application is. */
  async besideIt(w: DataWork, component: SnapshotComponent): Promise<Target> {
    const rendered = await this.rendered(w, rowOf(component, w.work));
    const {
      securityContext: _,
      initContainers: __,
      volumes: ___,
      ...pod
    } = podOf(rendered.find((m) => WORKLOADS.has(m.kind)));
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
  async receiving(
    w: DataWork,
    component: SnapshotComponent,
  ): Promise<Receiving> {
    const app = rowOf(component, w.work);
    const rendered = await this.rendered(w, app);
    const workload = load(
      rendered.find((m) => WORKLOADS.has(m.kind)).yaml,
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
      // Not asked for twice: a quota would count it twice, and refuse.
      const there = await this.claimOf(w, claims[at]);
      if (there && !there.metadata?.deletionTimestamp) continue;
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
    const made = await this.claimOf(w, claim);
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
  async asItself(
    w: DataWork,
    component: SnapshotComponent,
    step: InitStep,
  ): Promise<Target> {
    const app = rowOf(component, w.work);
    const why = whyNoCommand(app, [step]);
    if (why) throw new CannotGoOnError(why, component.label);
    const version = w.versions.get(component.applicationId);
    const own = ownImage({ source: component, version }, app.id);
    if (own) await this.images.copy(own.copy, w.work.stop);
    const image = own?.ref ?? version.image.ref;
    const rendered = await this.rendered(w, {
      ...app,
      imageRef: image,
    } as ApplicationEntity);
    const workload = rendered.find((m) => WORKLOADS.has(m.kind));
    for (const { kind, yaml } of rendered) {
      if (!BEFORE_IT.has(kind)) continue;
      await w.work.assertCurrent();
      await applyAppManifest(this.k8s, w.kubeconfig, yaml, w.namespace);
    }
    return { pod: podOf(workload), container: app.slug, image };
  }

  /** The tools of the database itself, with its own credentials, over the network of the instance. */
  async onDatabase(
    w: DataWork,
    database: SnapshotComponent,
    step?: string,
  ): Promise<{ target: Target; family: DumpFamily }> {
    const app = rowOf(database, w.work);
    const family = familyOf(engineOf(app));
    if (!family) {
      const works = step ? `The step "${step}" works` : 'Flui cannot work';
      throw new CannotGoOnError(
        `${works} on it, and only PostgreSQL and MariaDB databases are supported.`,
        database.label,
      );
    }
    const rendered = await this.rendered(w, app);
    return {
      family,
      target: {
        pod: podOf(rendered.find((m) => WORKLOADS.has(m.kind))),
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

  private claimOf(w: DataWork, name: string) {
    return this.k8s.getResource(w.kubeconfig, CLAIM, name, w.namespace);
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
}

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
