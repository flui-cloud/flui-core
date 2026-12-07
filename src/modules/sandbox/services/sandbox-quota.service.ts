import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { SANDBOX_QUOTA_NAME } from '../../shared/utils/quota-refusal.util';
import {
  buildSandboxQuotaManifests,
  SANDBOX_QUOTA_FINGERPRINT,
  SandboxQuota,
  sandboxQuotaFingerprint,
} from '../constants/sandbox-quota.manifest';
import {
  SandboxTenantEntity,
  SandboxTenantState,
} from '../entities/sandbox-tenant.entity';
import { SANDBOX_CONFIG, SandboxConfig } from '../sandbox.config';

/** Areas a guest holds or is about to: the ones whose quota must say what the settings say. */
const LIVE_STATES = [SandboxTenantState.READY, SandboxTenantState.CLAIMED];

export interface QuotaReconciliation {
  checked: number;
  reapplied: number;
  failed: number;
}

@Injectable()
export class SandboxQuotaService implements OnApplicationBootstrap {
  private readonly logger = new Logger(SandboxQuotaService.name);

  constructor(
    private readonly k8s: KubernetesService,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
    @InjectRepository(SandboxTenantEntity)
    private readonly tenants: Repository<SandboxTenantEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly encryption: EncryptionService,
  ) {}

  async apply(
    kubeconfig: string,
    namespace: string,
    quota: SandboxQuota = this.config.quota,
  ): Promise<void> {
    await this.k8s.applyManifest(
      kubeconfig,
      buildSandboxQuotaManifests(namespace, quota),
    );
    this.logger.log(`Sandbox quota applied to namespace ${namespace}`);
  }

  /**
   * The quota is read from the settings when the API starts, so a start is
   * when an area built under other settings can fall behind. Not awaited: a
   * guests' cluster that does not answer must not hold the API back.
   */
  onApplicationBootstrap(): void {
    if (!this.config.enabled) return;
    void this.reconcile().catch((error) =>
      this.logger.warn(
        `Guest quotas not checked: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }

  /**
   * Bring every live area to the quota the settings give now, touching only
   * the ones applied with other values. Raising a guest's room needs nothing
   * else; lowering it leaves what already runs alone and refuses what would
   * go past the new limit.
   */
  async reconcile(): Promise<QuotaReconciliation> {
    const wanted = sandboxQuotaFingerprint(this.config.quota);
    const live = await this.tenants.find({
      where: { state: In(LIVE_STATES) },
      select: { id: true, clusterId: true, namespace: true },
    });
    const result: QuotaReconciliation = {
      checked: 0,
      reapplied: 0,
      failed: 0,
    };
    const byCluster = new Map<string, string[]>();
    for (const tenant of live) {
      if (!tenant.clusterId || !tenant.namespace) continue;
      byCluster.set(tenant.clusterId, [
        ...(byCluster.get(tenant.clusterId) ?? []),
        tenant.namespace,
      ]);
    }
    for (const [clusterId, namespaces] of byCluster) {
      const kubeconfig = await this.kubeconfigFor(clusterId);
      if (!kubeconfig) {
        result.failed += namespaces.length;
        continue;
      }
      const { coreApi } = this.k8s.getKubeClient(kubeconfig);
      for (const namespace of namespaces) {
        result.checked++;
        try {
          const current = await coreApi
            .readNamespacedResourceQuota({
              name: SANDBOX_QUOTA_NAME,
              namespace,
            })
            .catch(() => null);
          if (
            current?.metadata?.annotations?.[SANDBOX_QUOTA_FINGERPRINT] ===
            wanted
          ) {
            continue;
          }
          await this.apply(kubeconfig, namespace);
          result.reapplied++;
        } catch (error) {
          result.failed++;
          this.logger.warn(
            `Quota of ${namespace} not brought forward: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    if (result.reapplied > 0 || result.failed > 0) {
      this.logger.log(
        `Guest quotas: ${result.reapplied} of ${result.checked} areas brought to the current settings, ${result.failed} not reached`,
      );
    }
    return result;
  }

  private async kubeconfigFor(clusterId: string): Promise<string | null> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    return cluster?.kubeconfigEncrypted
      ? this.encryption.decrypt(cluster.kubeconfigEncrypted)
      : null;
  }
}
