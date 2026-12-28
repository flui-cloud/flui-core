import { Injectable } from '@nestjs/common';
import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import {
  DumpTarget,
  dumpTargetOf,
} from '../../../backups/services/dump-target.util';
import { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import type { SnapshotComponent } from '../../core/stack-snapshot.core';
import { rowOf } from '../../executor/copy-components.service';
import { CannotGoOnError } from '../../executor/executor-errors';
import type { DataWork } from '../data-work';
import type { DataRun } from '../instance-data.core';
import { StepJob } from '../step-job.core';
import { GOES_AFTER_SECONDS, NOTICES_WHO_IS_GONE } from './copy-job.core';
import { OriginalSecretsService } from './original-secrets.service';
import { OriginalLookService, portFor } from './original-look.service';
import { DISK, EngineCopy, diskOfCopyFull } from './engines/engine-copy';
import { mostThatFits, sizeLabel, volumeBytesOf } from './real-data.core';

const ITS_OWN_SERVER = {
  name: 'FLUI_ON',
  valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } },
};

/** The job that copies a datastore with tools of its own, next to the original. */
@Injectable()
export class EngineCopyService {
  constructor(
    private readonly k8s: KubernetesService,
    private readonly secrets: OriginalSecretsService,
    private readonly originals: OriginalLookService,
  ) {}

  async engineJob(
    w: DataWork,
    run: DataRun,
    component: SnapshotComponent,
    source: ApplicationEntity,
    engine: EngineCopy,
  ): Promise<StepJob> {
    const { label } = component;
    const app = rowOf(component, w.work);
    const target = await this.originals.running(
      w.kubeconfig,
      source,
      engine,
      label,
    );
    const copy = await dumpTargetOf(this.k8s, w.kubeconfig, app, engine);
    const facts = await this.originals.lookInto(
      w.kubeconfig,
      source,
      engine,
      label,
      w.work.snapshot,
      copy?.node,
    );
    const signIn = engine.signIn(
      await this.secrets.signInOf(w.kubeconfig, app, engine),
      await this.secrets.signInOf(w.kubeconfig, source, engine),
    );
    if (!signIn) {
      throw new CannotGoOnError(
        'Flui does not know how to sign in to the one of the copy.',
        label,
      );
    }
    if (facts.fills && copy) {
      await this.assertDisk(copy, app, facts.fills, label);
    }
    const { memory, disk } = facts;
    const asked = (what: 'requests' | 'limits') => ({
      memory: String(memory[what]),
      'ephemeral-storage': String(disk[what]),
    });
    return {
      run,
      namespace: target.namespace,
      files: { ...engine.files, ...signIn },
      env: {
        FLUI_DB_HOST: target.host,
        FLUI_DB_PORT: String(target.port),
        FLUI_TO_HOST: `${app.slug}-svc.${w.namespace}.svc.cluster.local`,
        FLUI_TO_PORT: String(portFor(app, engine)),
        FLUI_MOST_BYTES: String(mostThatFits(volumeBytesOf(app.volumes))),
        FLUI_COPY_ID: run.id,
        FLUI_DISK_BYTES: String(disk.limits),
        FLUI_FROM_ON: target.node ?? '',
        FLUI_TO_ON: copy?.node ?? '',
        ...facts.tells,
      },
      pod: {
        containers: [
          {
            name: target.container,
            env: [...(target.env as Array<{ name: string }>), ITS_OWN_SERVER],
            envFrom: target.envFrom,
            resources: {
              requests: { cpu: '50m', ...asked('requests') },
              limits: { cpu: '500m', ...asked('limits') },
            },
          },
        ],
        imagePullSecrets: target.imagePullSecrets,
        tolerations: target.tolerations,
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        securityContext: NOTICES_WHO_IS_GONE,
      },
      container: target.container,
      image: engine.image ?? target.image,
      notOn: target.node,
      goesAfterSeconds: GOES_AFTER_SECONDS,
    };
  }

  /** The size of a volume is no limit where it is a folder of its server, which everything there shares. */
  private async assertDisk(
    copy: DumpTarget,
    { volumes }: ApplicationEntity,
    needed: number,
    label: string,
  ): Promise<void> {
    const at = (volumes ?? []).find((v) => v.mountPath)?.mountPath;
    if (!at) return;
    const said = await this.k8s.execInPod(
      copy.kubeconfig,
      copy.namespace,
      copy.labelSelector,
      copy.container,
      ['sh', '-c', `${DISK}; disk "$1"`, 'sh', at],
    );
    const free = Number.parseInt(said, 10);
    if (Number.isNaN(free)) {
      throw new CannotGoOnError(
        'The server the copy runs on did not say how much room it has on its disk, so nothing was copied. Ask again.',
        label,
      );
    }
    if (free >= needed) return;
    throw new CannotGoOnError(
      diskOfCopyFull(sizeLabel(needed), sizeLabel(Math.max(free, 0))),
      label,
    );
  }
}
