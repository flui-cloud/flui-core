import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { APP_ID_LABEL } from '../../applications/utils/app-remains';
import { POOLER_OF_LABEL } from '../../applications/utils/db-pooler.core';
import { POOLER_SWEEP_KINDS } from '../../applications/utils/pooler-sweep';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { INSTANCE_LABEL } from '../../infrastructure/egress/egress-policy.core';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { APPLICATION_KINDS } from '../../leftovers/leftovers.core';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { isInstanceNamespace } from '../core/stack-instance-names.core';
import { InstanceJobsService } from '../data/instance-jobs.service';
import { Remain, RemovalScope } from './removal-scope';

const IN_WORDS: Record<string, string> = {
  PersistentVolumeClaim: 'volume',
  Secret: 'secret',
  Certificate: 'certificate',
};

/**
 * The space of an instance on its cluster, and the reading that confirms
 * nothing of it is left there. Every method throws when the cluster does not
 * answer, so an empty list always means nothing is there.
 */
@Injectable()
export class InstanceSpaceRemoval {
  private readonly logger = new Logger(InstanceSpaceRemoval.name);

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly kubernetes: KubernetesService,
    private readonly encryption: EncryptionService,
    private readonly jobs: InstanceJobsService,
  ) {}

  /** Asked before anything is taken from the cluster: one that is off keeps everything as it is. */
  async assertAnswers({ cluster, instance }: RemovalScope): Promise<void> {
    await this.space(this.kubeconfigOf(cluster), instance.namespace);
  }

  /** A job that is over still holds the volumes it used, and they would never go with their application. */
  async clearJobs(scope: RemovalScope): Promise<Remain[]> {
    const { namespace } = scope.instance;
    const kubeconfig = this.kubeconfigOf(scope.cluster);
    const found = await this.space(kubeconfig, namespace);
    if (
      found &&
      !(await this.whyNotOurs(scope, found.metadata?.labels ?? {}))
    ) {
      await this.jobs.clear(kubeconfig, namespace);
    }
    return [];
  }

  /** Repeatable. Everything still inside goes with the space, whoever put it there. */
  async clear(scope: RemovalScope): Promise<Remain[]> {
    const { cluster, instance } = scope;
    const { namespace } = instance;
    const kubeconfig = this.kubeconfigOf(cluster);
    const found = await this.space(kubeconfig, namespace);
    if (found) {
      const doubt = await this.whyNotOurs(scope, found.metadata?.labels ?? {});
      if (doubt) {
        return [
          {
            kind: 'space',
            name: namespace,
            where: cluster.name,
            notOurs: true,
            reason: doubt,
          },
        ];
      }
      if (!found.metadata?.deletionTimestamp) {
        await this.kubernetes.deleteNamespace(kubeconfig, namespace);
      }
      const still = await this.space(kubeconfig, namespace);
      if (still) {
        return [
          {
            kind: 'space',
            name: namespace,
            where: cluster.name,
            reason: this.stillThere(`Space ${namespace}`, whatHoldsIt(still)),
          },
        ];
      }
    }
    return this.volumesOf(kubeconfig, scope);
  }

  /** Outside the space, wherever something says it belongs to one of the applications. */
  async elsewhere({ cluster, applications }: RemovalScope): Promise<Remain[]> {
    if (!applications.length) return [];
    const kubeconfig = this.kubeconfigOf(cluster);
    const ids = applications.map((app) => app.id).join(',');
    const left: Remain[] = [];
    for (const [label, kinds] of [
      [APP_ID_LABEL, APPLICATION_KINDS],
      [POOLER_OF_LABEL, POOLER_SWEEP_KINDS],
    ] as const) {
      for (const kind of kinds) {
        const items = await this.kubernetes.listResourcesOrThrow(
          kubeconfig,
          kind,
          `${label} in (${ids})`,
        );
        for (const { metadata } of items) {
          left.push({
            kind: IN_WORDS[kind] ?? kind,
            name: metadata.name,
            where: `${cluster.name}, in ${metadata.namespace}`,
          });
        }
      }
    }
    return left;
  }

  private async whyNotOurs(
    { instance, cluster }: RemovalScope,
    labels: Record<string, string>,
  ): Promise<string | null> {
    if (
      !isInstanceNamespace(instance.namespace) ||
      labels[INSTANCE_LABEL] !== instance.id
    ) {
      return 'A space with this name is on the cluster but is not marked as this instance’s, so Flui left it.';
    }
    const others = await this.applications.find({
      where: {
        clusterId: cluster.id,
        k8sNamespace: instance.namespace,
        deletedAt: IsNull(),
      },
      select: { id: true, name: true, stackInstanceId: true },
    });
    const other = others.find((app) => app.stackInstanceId !== instance.id);
    return other
      ? `"${other.name}" runs in it and is not part of this instance, so Flui left it.`
      : null;
  }

  /** The disk of a volume can outlive its space, or be kept on purpose by its storage. */
  private async volumesOf(
    kubeconfig: string,
    { instance, cluster }: RemovalScope,
  ): Promise<Remain[]> {
    const volumes = await this.kubernetes.listResourcesOrThrow(
      kubeconfig,
      'PersistentVolume',
      '',
    );
    return volumes
      .filter((v) => v.spec?.claimRef?.namespace === instance.namespace)
      .map((v) => ({
        kind: 'volume',
        name: `${v.spec.claimRef.name} (${v.metadata.name})`,
        where: cluster.name,
        reason:
          v.spec.persistentVolumeReclaimPolicy === 'Retain'
            ? 'It is set to be kept when nothing uses it, so its data is still there.'
            : this.stillThere(
                `Volume ${v.metadata.name}`,
                v.status?.message,
                'Its disk is not released yet.',
              ),
      }));
  }

  private stillThere(
    what: string,
    said: string | undefined,
    told = 'It is still being removed.',
  ): string {
    if (said) this.logger.warn(`${what} is still there: ${said}`);
    return told;
  }

  private space(kubeconfig: string, namespace: string): Promise<any> {
    return this.kubernetes.getResource(kubeconfig, 'Namespace', namespace);
  }

  private kubeconfigOf(cluster: ClusterEntity): string {
    if (!cluster.kubeconfigEncrypted) {
      throw new Error(`There are no credentials for cluster ${cluster.name}`);
    }
    return this.encryption.decrypt(cluster.kubeconfigEncrypted);
  }
}

/** What the cluster itself says it is waiting for. */
function whatHoldsIt(space: {
  status?: { conditions?: { status?: string; message?: string }[] };
}): string {
  const said = (space.status?.conditions ?? [])
    .filter((c) => c.status === 'True' && c.message)
    .map((c) => c.message);
  return said.join(' ');
}
