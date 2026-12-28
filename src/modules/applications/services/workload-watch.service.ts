import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  COMMAND_ANNOTATION,
  WorkloadState,
  WorkloadWatch,
} from '../../action-cycle/commands/workload-watch';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { CNPG_API_VERSION } from '../../postgres-ha/postgres-ha.constants';
import { databaseHaServes } from '../../postgres-ha/postgres-ha.types';
import { ApplicationEntity } from '../entities/application.entity';
import { AppResourcesRepository } from '../repositories/app-resources.repository';
import { ApplicationsRepository } from '../repositories/applications.repository';
import { CNPG_RESTART_ANNOTATION } from '../utils/database-ha-edits.core';
import { rangeOf } from './app-autoscaling.service';

const WORKLOADS = new Set(['Deployment', 'StatefulSet', 'DaemonSet']);

/** Counts of a workload as its controller reports them. */
export function workloadCounts(
  kind: string,
  resource: any,
): Omit<WorkloadState, 'autoscaling'> {
  const status = resource.status ?? {};
  const daemon = kind === 'DaemonSet';
  const updated = Number(
    (daemon ? status.updatedNumberScheduled : status.updatedReplicas) ?? 0,
  );
  const total = Number(
    (daemon ? status.currentNumberScheduled : status.replicas) ?? 0,
  );
  return {
    settled:
      Number(status.observedGeneration ?? 0) >=
      Number(resource.metadata?.generation ?? 0),
    desired: Number(
      (daemon ? status.desiredNumberScheduled : resource.spec?.replicas) ?? 0,
    ),
    ready: Number((daemon ? status.numberReady : status.readyReplicas) ?? 0),
    updated,
    outdated: Math.max(0, total - updated),
    restartedBy:
      resource.spec?.template?.metadata?.annotations?.[COMMAND_ANNOTATION],
  };
}

/** What the cluster runs for an application, for the check that follows an approved change. */
@Injectable()
export class WorkloadWatchService implements WorkloadWatch {
  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly applications: ApplicationsRepository,
    private readonly resources: AppResourcesRepository,
    private readonly kubernetes: KubernetesService,
    private readonly encryption: EncryptionService,
  ) {}

  async look(applicationId: string): Promise<WorkloadState> {
    const app = await this.applications.findById(applicationId);
    if (!app) {
      throw new NotFoundException(`Application ${applicationId} not found`);
    }
    const cluster = await this.clusters.findOne({
      where: { id: app.clusterId },
    });
    if (!cluster?.kubeconfigEncrypted) {
      throw new NotFoundException('The cluster cannot be reached');
    }
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    if (databaseHaServes(app.databaseHa)) {
      return this.highlyAvailable(app, app.databaseHa.cluster, kubeconfig);
    }
    const primary = (await this.resources.findByApplicationId(app.id)).find(
      (r) => WORKLOADS.has(r.kind),
    );
    const kind = primary?.kind ?? 'Deployment';
    const resource = await this.kubernetes.getResource(
      kubeconfig,
      kind,
      primary?.name ?? app.id,
      app.k8sNamespace,
    );
    if (!resource) throw new NotFoundException('The application is not there');
    return {
      ...workloadCounts(kind, resource),
      autoscaling: await this.autoscaling(app, kubeconfig),
    };
  }

  /** `null` when the cluster did not say, which is not the same as off. */
  private async autoscaling(
    app: ApplicationEntity,
    kubeconfig: string,
  ): Promise<WorkloadState['autoscaling']> {
    const { min, max } = rangeOf(app.scaling);
    try {
      if (app.scaling?.queue) {
        const scaled = await this.kubernetes.readObject(
          kubeconfig,
          'keda.sh/v1alpha1',
          'ScaledObject',
          `${app.slug}-queue`,
          app.k8sNamespace,
        );
        return {
          running: Boolean(scaled),
          min: Number(scaled?.spec?.minReplicaCount ?? min),
          max: Number(scaled?.spec?.maxReplicaCount ?? max),
        };
      }
      const hpa = await this.kubernetes.getResource(
        kubeconfig,
        'HorizontalPodAutoscaler',
        `${app.slug}-hpa`,
        app.k8sNamespace,
      );
      return {
        running: Boolean(hpa),
        min: Number(hpa?.spec?.minReplicas ?? min),
        max: Number(hpa?.spec?.maxReplicas ?? max),
      };
    } catch {
      return { running: null, min, max };
    }
  }

  /** The database operator copies the restart mark to each instance it has replaced. */
  private async highlyAvailable(
    app: ApplicationEntity,
    name: string,
    kubeconfig: string,
  ): Promise<WorkloadState> {
    const cluster = await this.kubernetes.readObject(
      kubeconfig,
      CNPG_API_VERSION,
      'Cluster',
      name,
      app.k8sNamespace,
    );
    if (!cluster) throw new NotFoundException('The database is not there');
    const annotations = cluster.metadata?.annotations ?? {};
    const restartedAt = annotations[CNPG_RESTART_ANNOTATION];
    const pods = await this.kubernetes.listPodsByLabel(
      kubeconfig,
      app.k8sNamespace,
      `cnpg.io/cluster=${name},cnpg.io/podRole=instance`,
    );
    const updated = pods.filter(
      (pod) =>
        !restartedAt ||
        pod.metadata?.annotations?.[CNPG_RESTART_ANNOTATION] === restartedAt,
    ).length;
    return {
      settled: true,
      desired: Number(cluster.spec?.instances ?? 0),
      ready: Number(cluster.status?.readyInstances ?? 0),
      updated,
      outdated: Math.max(0, pods.length - updated),
      restartedBy: annotations[COMMAND_ANNOTATION],
    };
  }
}
