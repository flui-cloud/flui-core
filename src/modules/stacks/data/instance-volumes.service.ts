import { Injectable } from '@nestjs/common';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationVolumeClaimsService } from '../../applications/services/application-volume-claims.service';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { CannotGoOnError } from '../executor/executor-errors';
import type { InstanceData } from './instance-data.core';
import { statusOf } from './instance-jobs.service';
import { SAVED_LABEL, SavedVolume } from './volume-copies.core';

const CLAIM = 'PersistentVolumeClaim';
const SERVER = 'volume.kubernetes.io/selected-node';

export interface Place {
  owns: (app: ApplicationEntity) => boolean;
  namespace: string;
  kubeconfig: string;
  assertCurrent: () => Promise<void>;
}

/** The volumes of an instance, or of a permanent copy that is being made: only those of its own applications, and what a save kept of them. */
@Injectable()
export class InstanceVolumesService {
  constructor(
    private readonly claims: ApplicationVolumeClaimsService,
    private readonly k8s: KubernetesService,
  ) {}

  /** How many are still there. Only volumes of an application of it, in its own space. */
  async drop(of: Place, app: ApplicationEntity): Promise<number> {
    const claims = await this.claimsOf(of, app);
    for (const { name } of claims) {
      await of.assertCurrent();
      await this.k8s.deleteResource(of.kubeconfig, CLAIM, name, of.namespace);
    }
    return claims.length;
  }

  /** The volumes it runs on, as they would be made again. Not the copies somebody made of them. */
  async runningOn(of: Place, app: ApplicationEntity): Promise<SavedVolume[]> {
    const found: SavedVolume[] = [];
    for (const { name } of await this.claimsOf(of, app, true)) {
      const claim = await this.k8s.getResource(
        of.kubeconfig,
        CLAIM,
        name,
        of.namespace,
      );
      const { metadata, spec } = claim ?? {};
      if (!spec) continue;
      found.push({
        app: app.id,
        claim: name,
        kept: '',
        size: spec.resources?.requests?.storage ?? '1Gi',
        storageClass: spec.storageClassName,
        accessModes: spec.accessModes ?? ['ReadWriteOnce'],
        labels: metadata.labels ?? {},
        server: metadata.annotations?.[SERVER],
      });
    }
    return found;
  }

  /** The server a volume is on, once something used it. Undefined when it is not there. */
  async serverOf(
    { kubeconfig, namespace }: Pick<Place, 'kubeconfig' | 'namespace'>,
    claim: string,
  ): Promise<{ isThere: boolean; server?: string }> {
    const found = await this.k8s.getResource(
      kubeconfig,
      CLAIM,
      claim,
      namespace,
    );
    return {
      isThere: !!found && !found.metadata?.deletionTimestamp,
      server: found?.metadata?.annotations?.[SERVER],
    };
  }

  all({ kubeconfig, namespace }: Place): Promise<any[]> {
    return this.k8s.listResourcesOrThrow(kubeconfig, CLAIM, '', namespace);
  }

  /** The one that keeps what is on a volume, or that volume once more. Asked twice it is one. */
  async make(
    of: Place,
    { storageClass, accessModes }: SavedVolume,
    made: { name: string; size: string; labels: Record<string, string> },
  ): Promise<void> {
    // Looked for first: a quota counts it twice, and refuses before anybody says that it is there.
    if ((await this.serverOf(of, made.name)).isThere) return;
    await of.assertCurrent();
    try {
      await this.k8s.createObject(of.kubeconfig, {
        apiVersion: 'v1',
        kind: CLAIM,
        metadata: {
          name: made.name,
          namespace: of.namespace,
          labels: { 'app.kubernetes.io/managed-by': 'flui', ...made.labels },
        },
        spec: {
          accessModes,
          resources: { requests: { storage: made.size } },
          ...(storageClass ? { storageClassName: storageClass } : {}),
        },
      });
    } catch (error) {
      if (statusOf(error) !== 409) throw error;
    }
  }

  /** What saves kept and nothing puts back any more: all but the one that is whole. How many are still there. */
  async dropKept(
    of: Place,
    { saved }: Pick<InstanceData, 'saved'>,
  ): Promise<number> {
    const keep = new Set(saved?.volumes?.map((v) => v.kept));
    const there = await this.k8s.listResourcesOrThrow(
      of.kubeconfig,
      CLAIM,
      SAVED_LABEL,
      of.namespace,
    );
    const left = there.filter(({ metadata }) => !keep.has(metadata.name));
    for (const { metadata } of left) {
      await of.assertCurrent();
      await this.k8s.deleteResource(
        of.kubeconfig,
        CLAIM,
        metadata.name,
        of.namespace,
      );
    }
    return left.length;
  }

  private claimsOf(of: Place, app: ApplicationEntity, excludeCopies = false) {
    if (!of.owns(app) || app.k8sNamespace !== of.namespace) {
      throw new CannotGoOnError(
        'It is not of this copy, so its data was left alone.',
        app.componentName,
      );
    }
    return this.claims.listForApplication(of.kubeconfig, app, {
      statefulSetNames: new Set(
        app.workloadKind === 'StatefulSet' ? [app.slug] : [],
      ),
      mustAnswer: true,
      excludeCopies,
    });
  }
}
