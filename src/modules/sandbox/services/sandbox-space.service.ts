import { Inject, Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { SANDBOX_QUOTA_NAME } from '../../shared/utils/quota-refusal.util';
import {
  SandboxTenantEntity,
  SandboxTenantState,
} from '../entities/sandbox-tenant.entity';
import {
  SandboxSpaceDto,
  SandboxSpaceQuotaDto,
  SandboxSpaceEstimateDto,
  SandboxSpaceVulnerabilitiesDto,
} from '../dto/sandbox-space.dto';
import { ManagementService } from '../../management/services/management.service';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { cpuMillis, memoryMi } from '../constants/sandbox-space-availability';
import {
  FLUI_ITSELF,
  SizeOffer,
  cheapestFit,
  estimateNeeds,
} from './sandbox-space-estimate';
import { VulnerabilityFeedService } from '../../security/vulnerability-feed.service';
import { spaceVulnerabilities } from './sandbox-space-vulnerabilities';
import { SANDBOX_CONFIG, SandboxConfig } from '../sandbox.config';
import { SandboxSpaceReader } from './sandbox-space.reader';

type QuotaStatus = Record<string, string | undefined>;

const ESTIMATED_PROVIDERS = [
  CloudProvider.HETZNER,
  CloudProvider.SCALEWAY,
  CloudProvider.OVH,
];

const unpriced = (provider: string) => ({
  provider,
  serverType: null,
  cores: null,
  memoryGb: null,
  diskGb: null,
  location: null,
  monthlyNet: null,
});

/** Quota keys as the space's ResourceQuota names them. */
const KEYS = {
  cpu: 'requests.cpu',
  memory: 'requests.memory',
  storage: 'requests.storage',
  pods: 'pods',
} as const;

/**
 * A signed-in guest's own share of the demo, read from their space's quota
 * rather than from the cluster: what the guest may use and uses is theirs to
 * know, how big and how busy the machines under them are is not.
 */
@Injectable()
export class SandboxSpaceService implements SandboxSpaceReader {
  private readonly logger = new Logger(SandboxSpaceService.name);

  constructor(
    @InjectRepository(SandboxTenantEntity)
    private readonly tenants: Repository<SandboxTenantEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly k8s: KubernetesService,
    private readonly encryption: EncryptionService,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
    private readonly moduleRef: ModuleRef,
  ) {}

  async view(userId: string): Promise<SandboxSpaceDto> {
    const tenant = await this.tenants.findOne({
      where: { userId, state: SandboxTenantState.CLAIMED },
    });
    const clusterId = tenant?.clusterId ?? this.config.clusterId ?? null;
    const [cluster, apps, status] = await Promise.all([
      clusterId
        ? this.clusters.findOne({
            where: { id: clusterId },
            select: { id: true, provider: true, region: true },
          })
        : null,
      this.applications.find({
        where: { userId, deletedAt: IsNull() },
        order: { createdAt: 'ASC' },
      }),
      tenant ? this.quotaStatus(tenant) : { used: {} },
    ]);
    return {
      hasArea: tenant !== null,
      clusterId,
      provider: cluster?.provider ? String(cluster.provider) : null,
      region: cluster?.region ?? null,
      quota: this.quota(status),
      applications: apps.map((app) => ({
        id: app.id,
        name: app.name,
        slug: app.slug,
        status: String(app.status),
        replicas: app.replicas ?? 1,
        cpuRequest: app.resources?.cpu?.request ?? null,
        memoryRequest: app.resources?.memory?.request ?? null,
      })),
    };
  }

  /**
   * What the guest's space may use and uses. Before the first deploy nothing
   * is used; when the quota cannot be read, use is unknown and left null.
   */
  async quotaFor(userId: string): Promise<SandboxSpaceQuotaDto> {
    const tenant = await this.tenants.findOne({
      where: { userId, state: SandboxTenantState.CLAIMED },
    });
    if (!tenant) return this.quota({ used: {} });
    return this.quota(await this.quotaStatus(tenant));
  }

  /** The known vulnerabilities of the images the guest's own space runs. */
  async vulnerabilities(
    userId: string,
  ): Promise<SandboxSpaceVulnerabilitiesDto> {
    const tenant = await this.tenants.findOne({
      where: { userId, state: SandboxTenantState.CLAIMED },
    });
    if (!tenant) {
      return spaceVulnerabilities({ feedGeneratedAt: null, images: [] }, '');
    }
    const feed = this.moduleRef.get(VulnerabilityFeedService, {
      strict: false,
    });
    const report = await feed.forCluster(tenant.clusterId);
    return spaceVulnerabilities(report, tenant.namespace);
  }

  /**
   * What the same applications would cost on a Flui of the guest's own, from
   * the providers' catalogues this installation already reads. A provider
   * whose prices it cannot read says so rather than being left out quietly.
   */
  async estimate(userId: string): Promise<SandboxSpaceEstimateDto> {
    const quota = await this.quotaFor(userId);
    const needs = estimateNeeds(
      cpuMillis(quota.cpu.used),
      memoryMi(quota.memory.used),
    );
    const management = this.moduleRef.get(ManagementService, {
      strict: false,
    });
    const options = await Promise.all(
      ESTIMATED_PROVIDERS.map(async (provider) => {
        try {
          const offers = (await management.getNodeSizes(
            provider,
          )) as unknown as SizeOffer[];
          const fit = cheapestFit(provider, offers, needs);
          return fit
            ? { ...fit, priced: true }
            : { ...unpriced(provider), priced: true };
        } catch {
          return { ...unpriced(provider), priced: false };
        }
      }),
    );
    return { needs: { ...needs, flui: { ...FLUI_ITSELF } }, options };
  }

  private quota(status: { used: QuotaStatus } | null): SandboxSpaceQuotaDto {
    const q = this.config.quota;
    const used = (key: string): string | null =>
      status ? (status.used[key] ?? '0') : null;
    return {
      cpu: { hard: q.cpuRequest, used: used(KEYS.cpu) },
      memory: { hard: q.memoryRequest, used: used(KEYS.memory) },
      storage: { hard: q.storage, used: used(KEYS.storage) },
      pods: { hard: String(q.pods), used: used(KEYS.pods) },
    };
  }

  private async quotaStatus(
    tenant: SandboxTenantEntity,
  ): Promise<{ used: QuotaStatus } | null> {
    try {
      const cluster = await this.clusters.findOne({
        where: { id: tenant.clusterId },
      });
      if (!cluster?.kubeconfigEncrypted) return null;
      const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
      const { coreApi } = this.k8s.getKubeClient(kubeconfig);
      const quota = await coreApi.readNamespacedResourceQuota({
        name: SANDBOX_QUOTA_NAME,
        namespace: tenant.namespace,
      });
      return { used: (quota.status?.used ?? {}) as QuotaStatus };
    } catch (error) {
      this.logger.warn(
        `Space ${tenant.namespace}: quota not read (${error instanceof Error ? error.message : String(error)})`,
      );
      return null;
    }
  }
}
