import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThan, Not, Repository } from 'typeorm';
import { RELEASE } from '../../config/release.config';
import { CAKeypairEntity } from '../access/entities/ca-keypair.entity';
import { ActionCycleService } from '../action-cycle/action-cycle.service';
import { AccessRequestEntity } from '../iam/entities/access-request.entity';
import { IamRoleBindingEntity } from '../iam/entities/iam-role-binding.entity';
import {
  ClusterEntity,
  ClusterStatus,
} from '../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import { NodeMaintenanceService } from '../node-maintenance/node-maintenance.service';
import {
  PLATFORM_UPDATE_COMPONENTS,
  repositoryOf as fluiRepositoryOf,
} from '../platform-updates/constants/platform-update-components';
import { ReleaseManifestService } from '../platform-updates/services/release-manifest.service';
import { isNewerThan } from '../platform-updates/utils/version-compare';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import {
  AvailableRelease,
  ClusterFindings,
  buildExposure,
} from './exposure.core';
import {
  NodeHygiene,
  OverviewSight,
  RUNTIME_NOT_SET_UP,
  SecurityOverview,
  buildAccess,
  buildNodes,
  k3sBehind,
  overallState,
} from './security-overview.core';
import { VulnerabilityFeedService } from './vulnerability-feed.service';
import { NodeAccessService } from './node-access/node-access.service';

/**
 * One reading of the installation's security, computed here once so the
 * dashboard, the CLI and the agents give the same verdict. A cluster that
 * cannot be read is named as such, never counted as clean.
 */
@Injectable()
export class SecurityOverviewService {
  private readonly logger = new Logger(SecurityOverviewService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(CAKeypairEntity)
    private readonly cas: Repository<CAKeypairEntity>,
    @InjectRepository(AccessRequestEntity)
    private readonly requests: Repository<AccessRequestEntity>,
    @InjectRepository(IamRoleBindingEntity)
    private readonly bindings: Repository<IamRoleBindingEntity>,
    private readonly feed: VulnerabilityFeedService,
    private readonly maintenance: NodeMaintenanceService,
    private readonly cycle: ActionCycleService,
    private readonly releases: ReleaseManifestService,
    private readonly kube: KubernetesService,
    private readonly encryption: EncryptionService,
    private readonly nodeAccess: NodeAccessService,
  ) {}

  /**
   * Only the blocks the caller may see are read, and only those are returned.
   * `recheck` re-reads the vulnerability file first, bypassing its cache.
   */
  async overview(
    userId: string,
    sight: OverviewSight,
    recheck = false,
    now = new Date(),
  ): Promise<SecurityOverview> {
    const [infrastructure, access] = await Promise.all([
      sight.infrastructure ? this.infrastructure(recheck, now) : null,
      sight.access ? this.access(userId, sight.canRevoke, now) : null,
    ]);
    const states = [
      infrastructure?.exposure.state,
      infrastructure?.nodeHygiene.state,
      access?.state,
    ].filter((s): s is NonNullable<typeof s> => !!s);
    return {
      state: overallState(states),
      checkedAt: now.toISOString(),
      release: RELEASE.version,
      ...(infrastructure ?? {}),
      ...(access ? { access } : {}),
    };
  }

  private async infrastructure(recheck: boolean, now: Date) {
    const [clusters, feed] = await Promise.all([
      this.clusters.find({
        where: { status: Not(ClusterStatus.DELETED) },
        relations: ['nodes'],
      }),
      this.feed.feed(recheck),
    ]);
    const [release, perCluster, ca] = await Promise.all([
      this.availableRelease(),
      Promise.all(clusters.map((c) => this.readCluster(c))),
      this.cas.findOne({
        where: { isActive: true },
        order: { createdAt: 'DESC' },
        select: { id: true, createdAt: true },
      }),
    ]);
    return {
      clusters: clusters.length,
      nodes: clusters.reduce((n, c) => n + (c.nodes?.length ?? 0), 0),
      exposure: buildExposure(
        perCluster.map((c) => c.findings),
        feed,
        release,
      ),
      nodeHygiene: buildNodes(
        perCluster.flatMap((c) => c.nodes ?? []),
        RELEASE.k3s.version,
        ca?.createdAt?.toISOString() ?? null,
        perCluster.filter((c) => !c.nodes).map((c) => c.findings.clusterName),
        now,
      ),
      runtime: RUNTIME_NOT_SET_UP,
    };
  }

  private async access(userId: string, canRevoke: boolean, now: Date) {
    const [concessions, pending, temporary, signIns] = await Promise.all([
      this.cycle.listConcessions(userId),
      this.requests.count({ where: { status: 'pending' } }),
      this.bindings.count({ where: { expiresAt: MoreThan(now) } }),
      this.nodeAccess.signIns(now),
    ]);
    return buildAccess(
      concessions
        .filter((c) => !c.revokedAt)
        .map((c) => ({
          id: c.id,
          action: c.action,
          sentence: c.sentence,
          since: c.createdAt.toISOString(),
          lastUsedAt: c.lastUsedAt?.toISOString() ?? null,
        })),
      canRevoke,
      pending,
      temporary,
      signIns,
    );
  }

  private async readCluster(cluster: ClusterEntity): Promise<{
    findings: ClusterFindings;
    nodes: Array<Omit<NodeHygiene, 'rebootOverdue'>> | null;
  }> {
    const [report, view, k3s] = await Promise.all([
      this.feed.forCluster(cluster.id).catch((error: Error) => {
        this.logger.warn(`${cluster.name}: images not read: ${error.message}`);
        return null;
      }),
      this.maintenance.view(cluster.id).catch((error: Error) => {
        this.logger.warn(`${cluster.name}: nodes not read: ${error.message}`);
        return null;
      }),
      this.kubeletVersions(cluster),
    ]);
    const findings = {
      clusterName: cluster.name,
      images: report?.images ?? null,
    };
    if (!view) return { findings, nodes: null };
    const nodes = view.nodes.map((n) => ({
      cluster: cluster.name,
      node: n.name,
      securityUpdates: n.securityUpdates,
      rebootRequired: n.rebootRequired,
      rebootPendingSince: n.rebootRequired ? n.waitingSince : null,
      rebootAt: n.rebootRequired ? view.nextWindow : null,
      k3s: k3s.get(n.name) ?? null,
      k3sBehind: k3sBehind(k3s.get(n.name) ?? null, RELEASE.k3s.version),
    }));
    return { findings, nodes };
  }

  private async kubeletVersions(
    cluster: ClusterEntity,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!cluster.kubeconfigEncrypted || cluster.provider === 'byos') return out;
    try {
      const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
      for (const node of await this.kube.listNodes(kubeconfig)) {
        const name = node.metadata?.name;
        const version = node.status?.nodeInfo?.kubeletVersion;
        if (name && version) out.set(name, version);
      }
    } catch (error) {
      this.logger.warn(
        `${cluster.name}: K3s versions not read: ${(error as Error).message}`,
      );
    }
    return out;
  }

  /** The newest published release above this one, with the images it runs. */
  private async availableRelease(): Promise<AvailableRelease | null> {
    try {
      const { manifest } = await this.releases.getManifest();
      const newer = manifest.releases.filter((r) =>
        isNewerThan(r.version, RELEASE.version),
      );
      const release = newer.reduce<(typeof newer)[number] | null>(
        (best, r) => (!best || isNewerThan(r.version, best.version) ? r : best),
        null,
      );
      if (!release) return null;
      const flui = PLATFORM_UPDATE_COMPONENTS.flatMap((def) => {
        const repository = fluiRepositoryOf(def);
        const tag = release.images?.[def.key];
        return repository && tag ? [`ghcr.io/${repository}:${tag}`] : [];
      });
      return {
        version: release.version,
        images: [...flui, ...(release.components?.images ?? [])],
      };
    } catch (error) {
      this.logger.warn(`Release index not read: ${(error as Error).message}`);
      return null;
    }
  }
}
