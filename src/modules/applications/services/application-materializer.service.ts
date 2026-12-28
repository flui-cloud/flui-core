import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationEnvVar } from '../interfaces/source-config.interface';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { ApplicationManifestGeneratorService } from './application-manifest-generator.service';
import { WorkloadNamespaceService } from './workload-namespace.service';
import { GhcrSecretRefreshService } from './ghcr-secret-refresh.service';
import { describeError } from '../../shared/utils/error.util';
import { applyAppManifest } from '../utils/app-manifest-scope';
import { withInstanceRuntime } from '../utils/runtime-rules';
import { sweepPoolerObjects } from '../utils/pooler-sweep';
import { ENV_HASH_ANNOTATION } from '../utils/env-hash.util';
import { load } from 'js-yaml';

const WAITABLE_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet']);
const MATERIALIZE_READINESS_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Non-persisted overrides applied to an in-memory clone of the app before
 * manifest generation — lets a migration stage a workload (e.g. replicas: 0,
 * or the rewired destination env for variant-B live-fenced staging) without
 * mutating the ApplicationEntity. `env` values are already single-encrypted
 * (the rewire plan), so the generator's decrypt-once render stays correct.
 */
export interface MaterializeOverrides {
  replicas?: number;
  env?: ApplicationEnvVar[];
  /** The node a dedicated app is pinned to on the destination cluster. */
  dedicatedNodeName?: string;
}

/**
 * Stands an application's workload up on an arbitrary cluster **without**
 * mutating the `ApplicationEntity` — the pre-cutover materialization the
 * app-migration machine runs against the destination. Because manifests are
 * cluster-agnostic (K8s object names derive from the slug, the env Secret is
 * decrypted control-plane-side, the GHCR pull secret re-materializes per
 * cluster) the same stored state reproduces the workload on any cluster. The
 * OIDC client (FQDN-keyed, global) and DNS are the caller's concern.
 */
@Injectable()
export class ApplicationMaterializerService {
  private readonly logger = new Logger(ApplicationMaterializerService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusterRepo: Repository<ClusterEntity>,
    private readonly kubernetesService: KubernetesService,
    private readonly encryptionService: EncryptionService,
    private readonly manifestGenerator: ApplicationManifestGeneratorService,
    private readonly ghcrSecretRefresh: GhcrSecretRefreshService,
    private readonly workloadNamespace: WorkloadNamespaceService,
  ) {}

  private async kubeconfigFor(clusterId: string): Promise<string> {
    const cluster = await this.clusterRepo.findOne({
      where: { id: clusterId },
    });
    if (!cluster?.kubeconfigEncrypted) {
      throw new Error(`Cluster ${clusterId} not found or kubeconfig missing`);
    }
    return this.encryptionService.decrypt(cluster.kubeconfigEncrypted);
  }

  /**
   * Apply the app's workload manifests to `targetClusterId` and wait for the
   * workload to become Ready. Server-side apply → idempotent (safe to re-run).
   * Does not create/repoint endpoints or DNS.
   */
  async materializeOnCluster(
    app: ApplicationEntity,
    targetClusterId: string,
    overrides?: MaterializeOverrides,
  ): Promise<void> {
    const kubeconfig = await this.kubeconfigFor(targetClusterId);
    // In-memory clone so overrides (e.g. staging at replicas 0) never touch the
    // persisted entity; the generator only reads fields.
    const wantedApp = this.withOverrides(app, overrides);

    const instance = await this.workloadNamespace.ensure(
      kubeconfig,
      app.k8sNamespace,
      {
        'flui.cloud/tier': 'user',
        ...(app.projectId ? { 'flui.cloud/project': app.projectId } : {}),
      },
      app.systemProtected ? undefined : targetClusterId,
      app.stackInstanceId,
    );
    const effectiveApp = withInstanceRuntime(wantedApp, instance);

    let imagePullSecretName: string | undefined;
    if (app.sourceType === ApplicationSourceType.GIT_BUILD && app.userId) {
      imagePullSecretName = await this.ghcrSecretRefresh.ensureSecretForApp(
        kubeconfig,
        app,
      );
      // GIT_BUILD images are private (ghcr.io) — without the pull secret the
      // pods would sit in ImagePullBackOff until the readiness timeout. Fail
      // fast with the real cause instead.
      if (!imagePullSecretName) {
        throw new Error(
          `Failed to create the GHCR pull secret on the destination cluster for ${app.slug} — cannot materialize a private image without it`,
        );
      }
    }

    const manifests = this.manifestGenerator.generateForDockerImage(
      effectiveApp,
      imagePullSecretName,
    );
    for (const m of manifests) {
      await applyAppManifest(
        this.kubernetesService,
        kubeconfig,
        m.yaml,
        effectiveApp.k8sNamespace,
      );
    }

    for (const m of manifests) {
      if (WAITABLE_KINDS.has(m.kind)) {
        this.logger.log(
          `[materialize] ${app.slug}: waiting for ${m.kind}/${m.name} on cluster ${targetClusterId}`,
        );
        await this.kubernetesService.waitForReady(
          kubeconfig,
          m.kind,
          m.name,
          app.k8sNamespace,
          MATERIALIZE_READINESS_TIMEOUT_MS,
        );
      }
    }
    this.logger.log(
      `[materialize] ${app.slug}: ${manifests.length} manifests applied + ready on cluster ${targetClusterId}`,
    );
  }

  private withOverrides(
    app: ApplicationEntity,
    overrides?: MaterializeOverrides,
  ): ApplicationEntity {
    if (
      overrides?.replicas === undefined &&
      overrides?.env === undefined &&
      overrides?.dedicatedNodeName === undefined
    ) {
      return app;
    }
    return {
      ...app,
      ...(overrides.replicas === undefined
        ? {}
        : { replicas: overrides.replicas }),
      ...(overrides.env === undefined ? {} : { env: overrides.env }),
      ...(overrides.dedicatedNodeName === undefined
        ? {}
        : { dedicatedNodeName: overrides.dedicatedNodeName }),
    } as ApplicationEntity;
  }

  async kubeconfigOf(clusterId: string): Promise<string> {
    return this.kubeconfigFor(clusterId);
  }

  /** Scale the app's workload on one cluster without touching the stored app. */
  /**
   * Whether the workload on the cluster already runs what
   * `materializeOnCluster` would apply and is Ready: same pod-template config
   * and env hashes, same replica count, rollout finished. Decided on the
   * generator's own change detector, so a caller can skip an apply-and-wait
   * that would change nothing.
   */
  async isCurrentOnCluster(
    app: ApplicationEntity,
    clusterId: string,
  ): Promise<boolean> {
    const desired = this.manifestGenerator
      .generateForDockerImage(app)
      .find((m) => WAITABLE_KINDS.has(m.kind));
    if (!desired) return false;
    const wanted = load(desired.yaml) as {
      spec?: {
        replicas?: number;
        template?: { metadata?: { annotations?: Record<string, string> } };
      };
    };
    const live = await this.kubernetesService.getResource(
      await this.kubeconfigFor(clusterId),
      desired.kind,
      desired.name,
      app.k8sNamespace,
    );
    if (!live) return false;
    const liveAnnotations = live.spec?.template?.metadata?.annotations ?? {};
    const wantedAnnotations =
      wanted.spec?.template?.metadata?.annotations ?? {};
    for (const key of ['flui.cloud/config-hash', ENV_HASH_ANNOTATION]) {
      if (liveAnnotations[key] !== wantedAnnotations[key]) return false;
    }
    const replicas = wanted.spec?.replicas ?? 1;
    const status = live.status ?? {};
    return (
      live.spec?.replicas === replicas &&
      (status.observedGeneration ?? 0) >= (live.metadata?.generation ?? 0) &&
      status.updatedReplicas === replicas &&
      status.readyReplicas === replicas
    );
  }

  async scaleOnCluster(
    app: ApplicationEntity,
    clusterId: string,
    replicas: number,
  ): Promise<void> {
    await this.kubernetesService.scaleWorkload(
      await this.kubeconfigFor(clusterId),
      app.workloadKind === 'StatefulSet' ? 'StatefulSet' : 'Deployment',
      app.k8sNamespace,
      app.slug,
      replicas,
    );
  }

  async waitReadyOnCluster(
    app: ApplicationEntity,
    clusterId: string,
  ): Promise<void> {
    await this.kubernetesService.waitForReady(
      await this.kubeconfigFor(clusterId),
      app.workloadKind === 'StatefulSet' ? 'StatefulSet' : 'Deployment',
      app.slug,
      app.k8sNamespace,
      MATERIALIZE_READINESS_TIMEOUT_MS,
    );
  }

  /** Wait until no pod of the app is left on a cluster. */
  async waitStoppedOnCluster(
    app: ApplicationEntity,
    clusterId: string,
    timeoutMs = 5 * 60 * 1000,
  ): Promise<void> {
    const kubeconfig = await this.kubeconfigFor(clusterId);
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const pods = await this.kubernetesService.listResourcesByLabel(
        kubeconfig,
        'Pod',
        app.k8sNamespace,
        `flui-app-id=${app.id}`,
      );
      const live = pods.filter(
        (p: any) =>
          !['Succeeded', 'Failed'].includes(p?.status?.phase) &&
          !p?.metadata?.labels?.['job-name'],
      );
      if (live.length === 0) return;
      await new Promise((r) => setTimeout(r, 3000));
    }
    throw new Error(
      `${app.slug} still has pods on cluster ${clusterId} after ${Math.round(timeoutMs / 1000)}s`,
    );
  }

  /**
   * Tear the app's workload down on a cluster (abort rollback of the
   * destination, or DESTROY of the drained source). Best-effort per resource;
   * names derive from the generated manifests, so no live cluster read needed.
   */
  async teardownOnCluster(
    app: ApplicationEntity,
    clusterId: string,
  ): Promise<void> {
    const kubeconfig = await this.kubeconfigFor(clusterId);
    const manifests = this.manifestGenerator.generateForDockerImage(app);
    for (const m of manifests) {
      await this.kubernetesService
        .deleteResource(kubeconfig, m.kind, m.name, app.k8sNamespace)
        .catch((err: unknown) =>
          this.logger.warn(
            `[teardown] ${app.slug}: delete ${m.kind}/${m.name} on ${clusterId} failed: ${describeError(
              err,
            )}`,
          ),
        );
    }
    const pooler = await sweepPoolerObjects(
      this.kubernetesService,
      kubeconfig,
      app.k8sNamespace,
      app.id,
    );
    for (const f of pooler.failed) {
      this.logger.warn(
        `[teardown] ${app.slug}: delete ${f.object} on ${clusterId} failed: ${f.error}`,
      );
    }
    // Claims a workload only makes once it runs (a StatefulSet's) are not
    // among the generated manifests, and a migration may have created them.
    const claims = await this.kubernetesService
      .listResourcesByLabel(
        kubeconfig,
        'PersistentVolumeClaim',
        app.k8sNamespace,
        `flui-app-id=${app.id}`,
      )
      .catch(() => [] as any[]);
    for (const claim of claims) {
      const name = claim?.metadata?.name;
      if (!name) continue;
      await this.kubernetesService
        .deleteResource(
          kubeconfig,
          'PersistentVolumeClaim',
          name,
          app.k8sNamespace,
        )
        .catch((err: unknown) =>
          this.logger.warn(
            `[teardown] ${app.slug}: delete PersistentVolumeClaim/${name} on ${clusterId} failed: ${describeError(
              err,
            )}`,
          ),
        );
    }
  }
}
