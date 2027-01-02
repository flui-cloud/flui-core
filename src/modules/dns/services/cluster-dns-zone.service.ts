import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Logger,
  Inject,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThan, Not, Repository } from 'typeorm';
import { ClusterDnsZoneEntity } from '../entities/cluster-dns-zone.entity';
import { assertWildcardPossible } from '../utils/wildcard-possible.util';
import { DnsZoneEntity } from '../entities/dns-zone.entity';
import { AppEndpointEntity } from '../entities/app-endpoint.entity';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { AssignDnsZoneDto } from '../dto/assign-dns-zone.dto';
import { ClusterDnsZoneResponseDto } from '../dto/cluster-dns-zone-response.dto';
import {
  SystemDnsStatusResponseDto,
  SystemAppDnsStatusDto,
} from '../dto/system-dns-status-response.dto';
import {
  CertificateStatus,
  Dns01Credential,
  Dns01SolverSpec,
} from '../../providers/interfaces/certificate-provider.interface';
import { ReconciliationStatus } from '../../infrastructure/shared/enums/reconciliation-status.enum';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import {
  AcmeCertificateService,
  Dns01WebhookConfig,
  makesWildcards,
} from '../../providers/services/acme-certificate.service';
import {
  FluiDnsWebhookState,
  readFluiDnsWebhook,
  usesFluiWebhook,
} from '../utils/flui-dns-webhook';
import { CertificateProvider } from '../../providers/enums/certificate-provider.enum';
import { ICredentialProvider } from '../../providers/interfaces/credential-provider.interface';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import {
  dnsAccountKeyWarning,
  dnsApiToken,
  dnsKeyPair,
} from '../../providers/utils/dns-key.util';
import { ConfigureIssuerDto } from '../dto/configure-issuer.dto';
import { ClusterDnsGateway } from '../gateway/cluster-dns.gateway';
import {
  ClusterWildcardStatus,
  DnsZoneReconciliationService,
} from './dns-zone-reconciliation.service';
import { InternalHostingMissingRequirement } from '../constants/internal-hosting-error';
import {
  AcmeChallengeInfoDto,
  AcmeOrderInfoDto,
  AcmeResolversDto,
  CertDiagnosticsResponseDto,
  CertificateDiagnosticsDto,
  CertificateRequestInfoDto,
} from '../dto/cert-diagnostics-response.dto';
import { AcmeResolversService } from './acme-resolvers.service';
import { acmeResolverSentence } from '../utils/acme-resolvers.core';
import { findPlatformEndpoint } from '../utils/platform-endpoint.util';
import { ClusterDnsReleaseService } from './cluster-dns-release.service';

type SolverType = 'http01' | 'dns01' | 'combined' | null;

function isOrderOwnedByRequest(
  order: AcmeOrderInfoDto,
  rawOrders: Array<{ body?: any; metadata?: any; spec?: any; status?: any }>,
  certificateRequestName: string,
): boolean {
  const raw = rawOrders.find(
    (ro) => (ro.body ?? ro).metadata?.name === order.name,
  );
  if (!raw) return false;
  const ord = raw.body ?? raw;
  return (
    ord.metadata?.ownerReferences?.some(
      (ref: { name: string }) => ref.name === certificateRequestName,
    ) ?? false
  );
}

@Injectable()
export class ClusterDnsZoneService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ClusterDnsZoneService.name);
  private readonly httpIssuerNames = [
    'letsencrypt-staging',
    'letsencrypt-production',
  ];
  private readonly dnsIssuerNames = [
    'letsencrypt-staging-wildcard',
    'letsencrypt-production-wildcard',
  ];

  constructor(
    @InjectRepository(ClusterDnsZoneEntity)
    private readonly clusterDnsZoneRepository: Repository<ClusterDnsZoneEntity>,
    @InjectRepository(DnsZoneEntity)
    private readonly dnsZoneRepository: Repository<DnsZoneEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applicationRepository: Repository<ApplicationEntity>,
    @InjectRepository(AppEndpointEntity)
    private readonly appEndpointRepository: Repository<AppEndpointEntity>,
    private readonly kubernetesService: KubernetesService,
    private readonly encryptionService: EncryptionService,
    private readonly acmeCertificateService: AcmeCertificateService,
    private readonly clusterDnsGateway: ClusterDnsGateway,
    private readonly dnsZoneReconciliationService: DnsZoneReconciliationService,
    @Inject('ICredentialProvider')
    private readonly credentialProvider: ICredentialProvider,
    private readonly acmeResolvers: AcmeResolversService,
    private readonly dnsRelease: ClusterDnsReleaseService,
  ) {}

  /**
   * Predicate used by every internal-hosting gating point. A cluster is
   * "internal-ready" iff it has the same prerequisites as public hosting:
   * a DNS zone assigned and a Ready wildcard issuer in cert-manager.
   *
   * Rationale: internal endpoints reuse the public endpoint pipeline
   * (per-app A record + per-app cert via DNS01/HTTP01). The only internal-
   * specific piece is the Traefik Middleware ForwardAuth applied in front
   * of the Ingress — that requires no extra cluster-wide infrastructure,
   * just the backend's own public URL (read from PUBLIC_API_URL /
   * FLUI_API_ENDPOINT / API_BASE_URL, populated by ApiDomainSyncService)
   * which is checked at
   * reconcile time with a fail-closed policy.
   */
  async getInternalHostingStatus(clusterId: string): Promise<{
    ready: boolean;
    missing: InternalHostingMissingRequirement[];
    zoneName?: string;
  }> {
    const missing: InternalHostingMissingRequirement[] = [];
    const zones = await this.getZonesForCluster(clusterId);
    if (zones.length === 0) {
      missing.push('dns_zone');
      return { ready: false, missing };
    }
    const wildcardIssuer = await this.resolveWildcardIssuer(clusterId);
    if (!wildcardIssuer) missing.push('wildcard_issuer');
    return {
      ready: missing.length === 0,
      missing,
      zoneName: zones[0].dnsZone?.zoneName,
    };
  }

  async hasInternalHosting(clusterId: string): Promise<boolean> {
    return (await this.getInternalHostingStatus(clusterId)).ready;
  }

  /**
   * A reconcile lives in a background promise, not in a durable job, so a
   * restart between "mark RECONCILING" and the terminal write leaves a row
   * claiming work nobody is doing — and the interface disables Remove while it
   * thinks so.
   *
   * The empty message is what separates the two: the in-flight marker is
   * written without one, while a truthful "waiting for ACME" always carries the
   * issuer's own text. The age guard is only because a resumed job may have
   * legitimately written RECONCILING moments ago.
   */
  async onApplicationBootstrap(): Promise<void> {
    const staleBefore = new Date(Date.now() - 10 * 60_000);
    try {
      const result = await this.clusterDnsZoneRepository.update(
        {
          reconciliationStatus: ReconciliationStatus.RECONCILING,
          errorMessage: IsNull(),
          updatedAt: LessThan(staleBefore),
        },
        {
          reconciliationStatus: ReconciliationStatus.ERROR,
          errorMessage:
            'Reconciliation was interrupted by a restart — reconcile again.',
        },
      );
      if (result.affected) {
        this.logger.warn(
          `Released ${result.affected} DNS zone assignment(s) left reconciling by an earlier restart`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `Could not release interrupted DNS zone assignments: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async assignZoneToCluster(
    clusterId: string,
    dto: AssignDnsZoneDto,
  ): Promise<ClusterDnsZoneEntity> {
    this.logger.log(
      `Assigning DNS zone ${dto.dnsZoneId} to cluster ${clusterId}`,
    );

    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }

    const dnsZone = await this.dnsZoneRepository.findOne({
      where: { id: dto.dnsZoneId },
    });
    if (!dnsZone) {
      throw new NotFoundException(`DNS zone ${dto.dnsZoneId} not found`);
    }

    const existing = await this.clusterDnsZoneRepository.findOne({
      where: { clusterId, dnsZoneId: dto.dnsZoneId },
    });

    if (existing) {
      throw new ConflictException(
        `DNS zone ${dto.dnsZoneId} is already assigned to cluster ${clusterId} (assignment ${existing.id}).`,
      );
    }

    assertWildcardPossible(dto.wildcardCertificate, dnsZone);
    const wildcardCertificate =
      dto.wildcardCertificate ?? makesWildcards(dnsZone.dnsProvider);
    // The wizard assigns the zone about 150ms after queueing the creation, and
    // the cluster is ready two and a half minutes later. Reconciling now only
    // reaches a cluster with no kubeconfig, and shows a failure the operator
    // cannot act on; the ready-time hook picks it up when there is one.
    const clusterReady = cluster.status === ClusterStatus.READY;
    const assignment = this.clusterDnsZoneRepository.create({
      clusterId,
      dnsZoneId: dto.dnsZoneId,
      certificateProvider: dto.certificateProvider ?? null,
      acmeEmail: dto.acmeEmail ?? null,
      wildcardCertificate,
      reconciliationStatus:
        wildcardCertificate && clusterReady
          ? ReconciliationStatus.RECONCILING
          : ReconciliationStatus.PENDING,
      ...(clusterReady
        ? {}
        : {
            errorMessage:
              'Waiting for the cluster to be ready — reconciled automatically once it is.',
          }),
    });

    const saved = await this.clusterDnsZoneRepository.save(assignment);
    if (!clusterReady) return saved;
    // Reconciling applies Secrets and ClusterIssuers and reads them back: on a
    // fresh cluster, with cert-manager still warming up, that is minutes of
    // cluster I/O. The assignment is already persisted, so the caller gets it
    // immediately in RECONCILING and follows the status instead of holding an
    // HTTP request open.
    void this.reconcileAssignment(saved.id).catch((err) =>
      this.logger.error(
        `Background reconcile of assignment ${saved.id} failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    return saved;
  }

  /**
   * Marks the assignment RECONCILING and does the cluster work in the
   * background. Same reason as the assign path: applying and reading back
   * Secrets and ClusterIssuers can take minutes on a cold cluster, and holding
   * the HTTP request open for it makes a working reconcile look hung.
   * Callers follow `reconciliationStatus` (and `errorMessage`) instead.
   */
  async startReconcileAssignment(
    assignmentId: string,
  ): Promise<ClusterDnsZoneEntity> {
    const assignment = await this.updateReconciliationStatus(
      assignmentId,
      ReconciliationStatus.RECONCILING,
    );
    void this.reconcileAssignment(assignmentId).catch((err) =>
      this.logger.error(
        `Background reconcile of assignment ${assignmentId} failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    return assignment;
  }

  /**
   * Brings one zone assignment to a truthful status, applying whatever cluster
   * state it needs on the way: the DNS-01 credential Secrets and the wildcard
   * ClusterIssuers, whose solver selectors must cover every assigned zone or
   * challenges for the non-primary ones fail with "no configured challenge
   * solvers".
   *
   * Every zone added after the initial issuer setup goes through here —
   * without it an assignment created as PENDING has no path out of PENDING,
   * since the issuer-configuration endpoints are the only other writers of
   * that column.
   */
  async reconcileAssignment(
    assignmentId: string,
  ): Promise<ClusterDnsZoneEntity> {
    const assignment = await this.getById(assignmentId);
    const clusterId = assignment.clusterId;

    await this.updateReconciliationStatus(
      assignmentId,
      ReconciliationStatus.RECONCILING,
    );

    try {
      await this.applyWildcardIssuersIfConfigured(clusterId);
      // The DNS half of the same idea, in the same place. The certificate has
      // always been a wildcard here — one cert for every application on the
      // cluster — while the records stayed per-application, so each new app
      // published a name of its own and waited about a minute for a resolver
      // to see it. The record covers the same set the certificate does.
      await this.publishClusterWildcardRecord(assignment);
      await this.refreshAssignmentStatuses(clusterId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Reconcile of DNS zone assignment ${assignmentId} failed: ${message}`,
      );
      await this.updateReconciliationStatus(
        assignmentId,
        ReconciliationStatus.ERROR,
        message,
      );
    }

    return await this.getById(assignmentId);
  }

  /** Whether `*.<cluster>` is published on this assignment's zone. */
  async getClusterWildcardStatus(
    assignmentId: string,
  ): Promise<ClusterWildcardStatus> {
    const assignment = await this.getById(assignmentId);
    if (!assignment.dnsZone) {
      return {
        status: 'unavailable',
        fqdn: null,
        hostnamePattern: null,
        expectedValue: null,
        actualValue: null,
      };
    }
    return this.dnsZoneReconciliationService.inspectClusterWildcard(
      assignment,
      assignment.dnsZone,
    );
  }

  /**
   * Publish it on request, for an assignment that already exists.
   *
   * The full reconcile does this too, but it also re-applies credential
   * Secrets and issuers and takes minutes on a cold cluster. An operator who
   * can see that one record is missing should be able to ask for that one
   * record.
   */
  async publishClusterWildcard(
    assignmentId: string,
  ): Promise<ClusterWildcardStatus> {
    const assignment = await this.getById(assignmentId);
    if (!assignment.dnsZone) {
      throw new BadRequestException(
        `Assignment ${assignmentId} has no DNS zone to publish into`,
      );
    }
    return this.dnsZoneReconciliationService.ensureClusterWildcardRecord(
      assignment,
      assignment.dnsZone,
    );
  }

  /**
   * Publish `*.<cluster>` on the assigned zone, so every application this
   * cluster hosts resolves the moment it exists instead of a minute later.
   *
   * Best-effort by design: a zone assignment whose issuers are in place is
   * usable without this, only slower per application. Failing the assignment
   * over an optimisation would trade a working cluster for a fast one.
   */
  private async publishClusterWildcardRecord(
    assignment: ClusterDnsZoneEntity,
  ): Promise<void> {
    try {
      const full = await this.clusterDnsZoneRepository.findOne({
        where: { id: assignment.id },
        relations: ['cluster', 'dnsZone'],
      });
      if (!full?.dnsZone) return;
      await this.dnsZoneReconciliationService.ensureClusterWildcardRecord(
        full,
        full.dnsZone,
      );
    } catch (err) {
      this.logger.warn(
        `Could not publish the cluster wildcard record for assignment ${assignment.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Re-applies the wildcard ClusterIssuers so their dns01 solvers cover every
   * zone currently assigned to the cluster. No-op when no zone wants wildcard
   * TLS or when no ACME email is known yet — those clusters get the full
   * solver set when the issuers are first configured.
   */
  private async applyWildcardIssuersIfConfigured(
    clusterId: string,
  ): Promise<void> {
    const assignments = await this.getZonesForCluster(clusterId);
    if (!assignments.some((a) => a.wildcardCertificate)) return;

    const acmeEmail = await this.resolveAcmeEmail(clusterId);
    if (!acmeEmail) {
      // Said out loud: the assignment used to sit in RECONCILING with no
      // message, and the one badge that would have explained it is hidden
      // whenever `certificateProvider` is null, which is exactly this case.
      this.logger.warn(
        `Cluster ${clusterId} has no ACME email, so no wildcard ClusterIssuer ` +
          'was applied. Set one on the zone assignment, or set ADMIN_EMAIL.',
      );
      return;
    }

    // Written back so the operator sees which address the certificates were
    // registered with, rather than an inherited one nothing shows.
    await this.clusterDnsZoneRepository.update(
      { clusterId, acmeEmail: IsNull() },
      { acmeEmail },
    );

    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) throw new NotFoundException(`Cluster ${clusterId} not found`);

    const kubeconfig = await this.getKubeconfig(cluster);
    await this.applyDnsCredentialSecrets(clusterId, kubeconfig);
    await this.applyDnsClusterIssuers(clusterId, kubeconfig, acmeEmail);
    this.watchIssuers(clusterId, kubeconfig, acmeEmail, [
      ...this.dnsIssuerNames,
    ]).catch((err) =>
      this.logger.error(
        `[${clusterId}] watchIssuers fatal error: ${err.message}`,
      ),
    );
  }

  /**
   * ACME email for the cluster: what the operator entered on any assignment
   * first, falling back to the email an existing ClusterIssuer already
   * registered with. Returns null when the cluster has never been given one.
   */
  async resolveAcmeEmail(clusterId: string): Promise<string | null> {
    const assignments = await this.getZonesForCluster(clusterId);
    const fromAssignment = assignments.find((a) => a.acmeEmail)?.acmeEmail;
    if (fromAssignment) return fromAssignment;

    // The same zone assigned elsewhere: whoever registered it named an email,
    // and it is the same zone and the same operator. Preferred over the
    // installation-wide address, which says nothing about who owns this name.
    if (assignments.length > 0) {
      const sameZone = await this.clusterDnsZoneRepository.findOne({
        where: assignments.map((a) => ({
          dnsZoneId: a.dnsZoneId,
          acmeEmail: Not(IsNull()),
        })),
        order: { createdAt: 'ASC' },
      });
      if (sameZone?.acmeEmail) return sameZone.acmeEmail;
    }

    try {
      const issuers = await this.getIssuers(clusterId);
      const fromIssuer = issuers.find((i) => i.email)?.email;
      if (fromIssuer) return fromIssuer;
    } catch (err) {
      this.logger.warn(
        `Could not read issuers of cluster ${clusterId} for the ACME email: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Last, and the same source the IP-mode bootstrap has always used. Never a
    // built-in default: an address nobody chose would register a real ACME
    // account under a name that does not exist.
    return process.env.ADMIN_EMAIL || null;
  }

  async getZonesForCluster(clusterId: string): Promise<ClusterDnsZoneEntity[]> {
    return await this.clusterDnsZoneRepository.find({
      where: { clusterId },
      relations: ['dnsZone', 'cluster'],
      order: { createdAt: 'ASC' },
    });
  }

  // Returns the first zone assigned to the cluster, or null. Used by cluster-
  // wide setup paths (issuer config, internal hosting, DNS provider lookup)
  // where any zone is acceptable. For endpoint creation, use getZoneForFqdn.
  async getZoneAssignment(
    clusterId: string,
  ): Promise<ClusterDnsZoneEntity | null> {
    const zones = await this.getZonesForCluster(clusterId);
    return zones[0] ?? null;
  }

  async getZoneAssignmentOrFail(
    clusterId: string,
  ): Promise<ClusterDnsZoneEntity> {
    const assignment = await this.getZoneAssignment(clusterId);

    if (!assignment) {
      throw new NotFoundException(
        `No DNS zone assigned to cluster ${clusterId}`,
      );
    }

    return assignment;
  }

  // Resolves which assigned zone an FQDN belongs to via longest-suffix match.
  // Returns null if no assigned zone covers the FQDN (caller decides whether
  // that's BYOD or an error).
  async getZoneForFqdn(
    clusterId: string,
    fqdn: string,
  ): Promise<ClusterDnsZoneEntity | null> {
    if (!fqdn) return null;
    const zones = await this.getZonesForCluster(clusterId);
    const normalized = fqdn.toLowerCase();
    const matches = zones.filter((z) => {
      const zoneName = z.dnsZone?.zoneName?.toLowerCase();
      if (!zoneName) return false;
      return normalized === zoneName || normalized.endsWith(`.${zoneName}`);
    });
    if (matches.length === 0) return null;
    matches.sort(
      (a, b) =>
        (b.dnsZone?.zoneName?.length ?? 0) - (a.dnsZone?.zoneName?.length ?? 0),
    );
    return matches[0];
  }

  async getById(id: string): Promise<ClusterDnsZoneEntity> {
    const assignment = await this.clusterDnsZoneRepository.findOne({
      where: { id },
      relations: ['dnsZone', 'cluster'],
    });

    if (!assignment) {
      throw new NotFoundException(
        `Cluster DNS zone assignment ${id} not found`,
      );
    }

    return assignment;
  }

  async removeAssignment(
    assignmentId: string,
    clusterId?: string,
  ): Promise<void> {
    const assignment = await this.getById(assignmentId);
    if (clusterId && assignment.clusterId !== clusterId) {
      throw new NotFoundException(
        `Cluster DNS zone assignment ${assignmentId} not found`,
      );
    }
    await this.withdrawBeforeRemoving([assignment]);
    await this.clusterDnsZoneRepository.remove(assignment);
    this.logger.log(
      `Removed DNS zone assignment ${assignmentId} from cluster ${assignment.clusterId}`,
    );
  }

  /**
   * Once the row is gone nothing can tell which records in the zone were this
   * cluster's, so they are withdrawn first. Best effort: a provider that does
   * not answer leaves records behind, never the assignment in place.
   */
  private async withdrawBeforeRemoving(
    assignments: ClusterDnsZoneEntity[],
  ): Promise<void> {
    const published = await this.appEndpointRepository.find({
      where: { clusterDnsZoneId: In(assignments.map((a) => a.id)) },
      select: { id: true, fqdn: true },
    });
    if (published.length > 0) {
      const names = published.slice(0, 5).map((e) => e.fqdn);
      const more = published.length > names.length ? ', …' : '';
      throw new ConflictException(
        `${published.length} application address${published.length === 1 ? ' is' : 'es are'} still published under this zone: ${names.join(', ')}${more}. ` +
          'Remove those addresses, or give them another one, before unassigning the zone.',
      );
    }
    for (const assignment of assignments) {
      try {
        const outcome = await this.dnsRelease.release([assignment.cluster], {
          zoneId: assignment.dnsZoneId,
        });
        for (const failure of outcome.failed) {
          this.logger.warn(
            `Could not withdraw ${failure.fqdn} before unassigning zone ${assignment.dnsZone?.zoneName}: ${failure.error}`,
          );
        }
      } catch (error) {
        this.logger.warn(
          `Could not withdraw the records of cluster ${assignment.clusterId} in zone ${assignment.dnsZone?.zoneName}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  async removeZoneFromCluster(clusterId: string): Promise<void> {
    const assignments = await this.getZonesForCluster(clusterId);
    if (assignments.length === 0) {
      throw new NotFoundException(
        `No DNS zone assigned to cluster ${clusterId}`,
      );
    }
    await this.withdrawBeforeRemoving(assignments);
    await this.clusterDnsZoneRepository.remove(assignments);
    this.logger.log(
      `Removed ${assignments.length} DNS zone assignment(s) from cluster ${clusterId}`,
    );
  }

  async updateCertConfigById(
    assignmentId: string,
    dto: Partial<AssignDnsZoneDto>,
  ): Promise<ClusterDnsZoneEntity> {
    const assignment = await this.getById(assignmentId);
    return this.applyCertConfigUpdate(assignment, dto);
  }

  async updateCertConfig(
    clusterId: string,
    dto: Partial<AssignDnsZoneDto>,
  ): Promise<ClusterDnsZoneEntity> {
    const assignment = await this.getZoneAssignmentOrFail(clusterId);
    return this.applyCertConfigUpdate(assignment, dto);
  }

  private async applyCertConfigUpdate(
    assignment: ClusterDnsZoneEntity,
    dto: Partial<AssignDnsZoneDto>,
  ): Promise<ClusterDnsZoneEntity> {
    if (!dto) {
      return assignment;
    }
    if (dto.certificateProvider !== undefined) {
      assignment.certificateProvider = dto.certificateProvider;
    }
    if (dto.acmeEmail !== undefined) {
      assignment.acmeEmail = dto.acmeEmail;
    }
    if (dto.wildcardCertificate !== undefined) {
      assertWildcardPossible(dto.wildcardCertificate, assignment.dnsZone);
      assignment.wildcardCertificate = dto.wildcardCertificate;
    }

    return await this.clusterDnsZoneRepository.save(assignment);
  }

  async updateReconciliationStatus(
    id: string,
    status: ReconciliationStatus,
    errorMessage?: string,
  ): Promise<ClusterDnsZoneEntity> {
    const assignment = await this.getById(id);

    assignment.reconciliationStatus = status;
    assignment.errorMessage = errorMessage ?? null;

    if (
      status === ReconciliationStatus.IN_SYNC ||
      status === ReconciliationStatus.ERROR
    ) {
      assignment.lastReconciliationAt = new Date();
    }

    return await this.clusterDnsZoneRepository.save(assignment);
  }

  async getIssuers(clusterId: string): Promise<
    {
      name: string;
      ready: boolean;
      email: string | null;
      solverType: SolverType;
      message: string | null;
    }[]
  > {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }

    const kubeconfig = await this.getKubeconfig(cluster);

    // Always check all 4 possible issuer names — return only those that exist
    const candidateNames = [
      'letsencrypt-staging',
      'letsencrypt-production',
      'letsencrypt-staging-wildcard',
      'letsencrypt-production-wildcard',
    ];

    const result: {
      name: string;
      ready: boolean;
      email: string | null;
      solverType: SolverType;
      message: string | null;
    }[] = [];

    for (const name of candidateNames) {
      const resource = await this.readClusterIssuerResilient(kubeconfig, name);

      if (resource) {
        const readyCondition = resource.status?.conditions?.find(
          (c: { type: string; status: string; message?: string }) =>
            c.type === 'Ready',
        );
        const solvers: any[] = resource.spec?.acme?.solvers ?? [];
        const hasDns01 = solvers.some((s) => s.dns01 != null);
        const hasHttp01 = solvers.some((s) => s.http01 != null);
        let solverType: SolverType = null;
        if (hasDns01 && hasHttp01) solverType = 'combined';
        else if (hasDns01) solverType = 'dns01';
        else if (hasHttp01) solverType = 'http01';

        result.push({
          name,
          ready: readyCondition?.status === 'True',
          email: resource.spec?.acme?.email ?? null,
          solverType,
          message: readyCondition?.message ?? null,
        });
      }
    }

    return result;
  }

  /**
   * Read a ClusterIssuer, tolerating transient cluster/API-server blips.
   *
   * `getResource` returns null on a clean 404 (issuer genuinely absent) and
   * throws on anything else (timeout, connection reset, 5xx). A single such
   * throw would otherwise abort the whole issuer scan and make an existing,
   * ready wildcard issuer look *missing* — which intermittently gated catalog
   * installs of building-block databases with "DNS zone not assigned". So we
   * retry only the thrown (transient) case; a 404 returns immediately (no
   * retry, no latency), and a persistent failure still surfaces after the
   * bounded attempts.
   */
  private async readClusterIssuerResilient(
    kubeconfig: string,
    name: string,
    attempts = 3,
    backoffMs = 400,
  ): Promise<Record<string, any> | null> {
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        return await this.kubernetesService.getResource(
          kubeconfig,
          'ClusterIssuer',
          name,
          '',
        );
      } catch (err) {
        lastErr = err;
        if (i < attempts - 1) {
          this.logger.warn(
            `Transient error reading ClusterIssuer ${name} (attempt ${i + 1}/${attempts}); retrying: ${err instanceof Error ? err.message : String(err)}`,
          );
          await new Promise((r) => setTimeout(r, backoffMs * (i + 1)));
        }
      }
    }
    throw lastErr;
  }

  /**
   * Returns the best available wildcard ClusterIssuer for the cluster, reading
   * live cert-manager state (the entity column is a preference hint only —
   * the actual issuers live in the cluster). Production is preferred over
   * staging when both are ready. Returns null when no wildcard issuer is
   * ready or when the cluster cannot be reached.
   */
  async resolveWildcardIssuer(clusterId: string): Promise<{
    issuerName: string;
    certificateProvider: CertificateProvider;
  } | null> {
    try {
      const issuers = await this.getIssuers(clusterId);
      const prod = issuers.find(
        (i) => i.name === 'letsencrypt-production-wildcard' && i.ready,
      );
      if (prod) {
        return {
          issuerName: prod.name,
          certificateProvider: CertificateProvider.LETS_ENCRYPT,
        };
      }
      const staging = issuers.find(
        (i) => i.name === 'letsencrypt-staging-wildcard' && i.ready,
      );
      if (staging) {
        return {
          issuerName: staging.name,
          certificateProvider: CertificateProvider.LETS_ENCRYPT_STAGING,
        };
      }
      return null;
    } catch (err) {
      this.logger.warn(
        `resolveWildcardIssuer(${clusterId}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  async configureIssuer(
    clusterId: string,
    dto: ConfigureIssuerDto,
  ): Promise<void> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }

    const kubeconfig = await this.getKubeconfig(cluster);

    const assignments = await this.getZonesForCluster(clusterId);
    const useDns01 = assignments.some((a) => a.wildcardCertificate);

    await this.setZoneReconciliationStatusByClusterId(
      clusterId,
      ReconciliationStatus.RECONCILING,
    );

    try {
      await this.applyHttpIssuers(clusterId, kubeconfig, dto.acmeEmail);

      if (useDns01) {
        await this.applyDnsIssuers(clusterId, kubeconfig, dto.acmeEmail);
        // Internal apps reuse the public endpoint pipeline (per-app DNS
        // record + per-app cert via the wildcard DNS01 issuer we just
        // applied). No extra cluster-wide provisioning needed: once the
        // wildcard issuer is Ready, `hasInternalHosting` returns true.
      }

      await this.refreshAssignmentStatuses(clusterId);

      // Determine which issuer names to watch based on configuration
      const issuersToWatch = useDns01
        ? [...this.httpIssuerNames, ...this.dnsIssuerNames]
        : [...this.httpIssuerNames];

      // Fire-and-forget: poll until all configured issuers are ready and emit WebSocket events
      this.watchIssuers(
        clusterId,
        kubeconfig,
        dto.acmeEmail,
        issuersToWatch,
      ).catch((err) =>
        this.logger.error(
          `[${clusterId}] watchIssuers fatal error: ${err.message}`,
        ),
      );
    } catch (err) {
      const message = err?.message ?? String(err);
      await this.setZoneReconciliationStatusByClusterId(
        clusterId,
        ReconciliationStatus.ERROR,
        message,
      );
      throw err;
    }
  }

  async configureIssuerByType(
    clusterId: string,
    dto: ConfigureIssuerDto,
    type: 'http' | 'dns',
  ): Promise<void> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }

    const kubeconfig = await this.getKubeconfig(cluster);

    await this.setZoneReconciliationStatusByClusterId(
      clusterId,
      ReconciliationStatus.RECONCILING,
    );

    try {
      if (type === 'http') {
        await this.applyHttpIssuers(clusterId, kubeconfig, dto.acmeEmail);
        await this.refreshAssignmentStatuses(clusterId);
        this.watchIssuers(clusterId, kubeconfig, dto.acmeEmail, [
          ...this.httpIssuerNames,
        ]).catch((err) =>
          this.logger.error(
            `[${clusterId}] watchIssuers fatal error: ${err.message}`,
          ),
        );
        return;
      }

      await this.applyDnsIssuers(clusterId, kubeconfig, dto.acmeEmail);
      await this.refreshAssignmentStatuses(clusterId);
      this.watchIssuers(clusterId, kubeconfig, dto.acmeEmail, [
        ...this.dnsIssuerNames,
      ]).catch((err) =>
        this.logger.error(
          `[${clusterId}] watchIssuers fatal error: ${err.message}`,
        ),
      );
    } catch (err) {
      const message = err?.message ?? String(err);
      await this.setZoneReconciliationStatusByClusterId(
        clusterId,
        ReconciliationStatus.ERROR,
        message,
      );
      throw err;
    }
  }

  async deleteIssuers(clusterId: string): Promise<void> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }

    const kubeconfig = await this.getKubeconfig(cluster);
    const issuerNames = [...this.httpIssuerNames, ...this.dnsIssuerNames];
    await this.deleteIssuerNames(clusterId, kubeconfig, issuerNames);
  }

  async deleteIssuersByType(
    clusterId: string,
    type: 'http' | 'dns',
  ): Promise<void> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }

    const kubeconfig = await this.getKubeconfig(cluster);
    const issuerNames =
      type === 'http' ? [...this.httpIssuerNames] : [...this.dnsIssuerNames];
    await this.deleteIssuerNames(clusterId, kubeconfig, issuerNames);
  }

  private async deleteIssuerNames(
    clusterId: string,
    kubeconfig: string,
    issuerNames: string[],
  ): Promise<void> {
    const deleted: string[] = [];
    const errors: string[] = [];

    for (const name of issuerNames) {
      try {
        await this.kubernetesService.deleteResource(
          kubeconfig,
          'ClusterIssuer',
          name,
          '',
        );
        deleted.push(name);
        this.logger.log(
          `Deleted ClusterIssuer ${name} from cluster ${clusterId}`,
        );
      } catch (err) {
        const msg = err?.message ?? String(err);
        // 404 = already gone — not an error
        if (msg.includes('404') || msg.toLowerCase().includes('not found')) {
          deleted.push(name);
          this.logger.log(
            `ClusterIssuer ${name} already absent in cluster ${clusterId}`,
          );
        } else {
          errors.push(`${name}: ${msg}`);
          this.logger.warn(`Failed to delete ClusterIssuer ${name}: ${msg}`);
        }
      }
    }

    if (errors.length > 0) {
      this.clusterDnsGateway.emitIssuerDeletionFailed(clusterId, {
        clusterId,
        error: errors.join('; '),
        timestamp: new Date(),
      });
      throw new Error(`Failed to delete some issuers: ${errors.join('; ')}`);
    }

    this.clusterDnsGateway.emitIssuerDeleted(clusterId, {
      clusterId,
      deletedIssuers: deleted,
      timestamp: new Date(),
    });
  }

  /**
   * Bootstrap HTTP-01 ClusterIssuers (staging + production) on a cluster
   * without requiring a DNS zone assignment. Used by the cluster-creation
   * flow for IP-mode (nip.io) clusters where no zone is configured but
   * per-app endpoints still need an issuer to resolve.
   */
  async bootstrapHttpIssuersForCluster(
    clusterId: string,
    acmeEmail: string,
  ): Promise<void> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }
    const kubeconfig = await this.getKubeconfig(cluster);
    await this.applyHttpIssuers(clusterId, kubeconfig, acmeEmail);
  }

  private async applyHttpIssuers(
    clusterId: string,
    kubeconfig: string,
    acmeEmail: string,
  ): Promise<void> {
    for (const provider of [
      CertificateProvider.LETS_ENCRYPT_STAGING,
      CertificateProvider.LETS_ENCRYPT,
    ]) {
      const acmeServerUrl =
        this.acmeCertificateService.getAcmeServerUrl(provider);
      const issuerName =
        this.acmeCertificateService.getIssuerName(acmeServerUrl);
      const manifest =
        this.acmeCertificateService.generateClusterIssuerManifest({
          email: acmeEmail,
          server: acmeServerUrl,
          privateKeySecretRef: `${issuerName}-key`,
          solverType: 'http01',
        });
      await this.kubernetesService.applyManifest(kubeconfig, manifest);
      this.logger.log(
        `Applied ClusterIssuer ${issuerName} (http01) to cluster ${clusterId}`,
      );
    }
  }

  /**
   * Step 1 of DNS wildcard setup: apply the DNS credential Secret of every DNS
   * provider the cluster's zones live on, and confirm each is readable before
   * returning. cert-manager validates the Secret at ClusterIssuer apply time
   * via its informer cache — the Secret must exist and be consistent before
   * step 2 is called.
   */
  async applyDnsSecret(clusterId: string): Promise<void> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }
    const kubeconfig = await this.getKubeconfig(cluster);
    await this.applyDnsCredentialSecrets(clusterId, kubeconfig);
  }

  /**
   * Step 2 of DNS wildcard setup: apply the wildcard ClusterIssuers.
   * Requires the DNS credential Secrets to already exist (call applyDnsSecret
   * first) — a provider missing its Secret is dropped from the solver set, and
   * a cluster where no provider can solve DNS-01 gets a BadRequest naming the
   * blocker per zone.
   */
  async applyDnsIssuersOnly(
    clusterId: string,
    dto: ConfigureIssuerDto,
  ): Promise<void> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }
    const kubeconfig = await this.getKubeconfig(cluster);

    await this.setZoneReconciliationStatusByClusterId(
      clusterId,
      ReconciliationStatus.RECONCILING,
    );

    try {
      await this.applyDnsClusterIssuers(clusterId, kubeconfig, dto.acmeEmail);
      await this.refreshAssignmentStatuses(clusterId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.setZoneReconciliationStatusByClusterId(
        clusterId,
        ReconciliationStatus.ERROR,
        message,
      );
      throw err;
    }

    this.watchIssuers(clusterId, kubeconfig, dto.acmeEmail, [
      ...this.dnsIssuerNames,
    ]).catch((err) =>
      this.logger.error(
        `[${clusterId}] watchIssuers fatal error: ${err.message}`,
      ),
    );
  }

  /**
   * Why a DNS provider cannot solve DNS-01 on this cluster, or null when it
   * can. DNS-01 solvers delegate TXT-record writes to a cert-manager webhook
   * that registers its own API group (e.g. acme.hetzner.com): without the
   * webhook, issuers apply cleanly but every challenge stalls with a "cannot
   * create resource" error. The webhook is DNS-provider-specific and
   * independent of the compute provider, so it can legitimately be missing on
   * BYOS/cross-provider clusters.
   */
  private async dns01BlockReason(
    dnsProvider: DnsProvider,
    kubeconfig: string,
  ): Promise<string | null> {
    if (!this.acmeCertificateService.supportsDns01(dnsProvider)) {
      return (
        `DNS-01 is not supported for DNS provider "${dnsProvider}" ` +
        `(supported: ${this.acmeCertificateService.listDns01Providers().join(', ')})`
      );
    }
    const webhook =
      this.acmeCertificateService.getDns01WebhookConfig(dnsProvider);

    let apiService: { status?: any } | null = null;
    try {
      apiService = await this.kubernetesService.getResource(
        kubeconfig,
        'APIService',
        `v1alpha1.${webhook.groupName}`,
        '',
      );
    } catch (err) {
      // A transient read failure must not drop a working provider from the
      // solver set — assume installed and let the challenge surface the truth.
      this.logger.warn(
        `DNS-01 webhook APIService check failed for ${dnsProvider}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
    if (!apiService) {
      return (
        `the DNS-01 webhook for "${webhook.groupName}" is not installed on the cluster ` +
        `(APIService v1alpha1.${webhook.groupName} not found)`
      );
    }

    const secretReady = await this.kubernetesService.secretExists(
      kubeconfig,
      webhook.secretName,
      'cert-manager',
    );
    if (!secretReady) {
      return `the credential Secret "${webhook.secretName}" is missing in the cert-manager namespace`;
    }
    return null;
  }

  private async applyDnsIssuers(
    clusterId: string,
    kubeconfig: string,
    acmeEmail: string,
  ): Promise<void> {
    await this.applyDnsCredentialSecrets(clusterId, kubeconfig);
    await this.applyDnsClusterIssuers(clusterId, kubeconfig, acmeEmail);
  }

  /** Distinct DNS providers across the zones assigned to a cluster. */
  private async getDnsProvidersForCluster(
    clusterId: string,
  ): Promise<DnsProvider[]> {
    const assignments = await this.getZonesForCluster(clusterId);
    return [
      ...new Set(
        assignments
          .map((a) => a.dnsZone?.dnsProvider)
          .filter((p): p is DnsProvider => !!p),
      ),
    ];
  }

  /**
   * Applies one credential Secret per DNS provider present on the cluster.
   * Best-effort per provider: a provider whose credentials are not configured
   * is skipped and later reported on its own zones, rather than failing the
   * whole cluster.
   */
  private async applyDnsCredentialSecrets(
    clusterId: string,
    kubeconfig: string,
  ): Promise<DnsProvider[]> {
    const applied: DnsProvider[] = [];
    for (const dnsProvider of await this.getDnsProvidersForCluster(clusterId)) {
      if (!this.acmeCertificateService.supportsDns01(dnsProvider)) continue;
      try {
        await this.applyDnsCredentialSecret(clusterId, kubeconfig, dnsProvider);
        await this.applyFluiDnsCredentialSecret(
          clusterId,
          kubeconfig,
          dnsProvider,
        );
        applied.push(dnsProvider);
      } catch (err) {
        this.logger.warn(
          `Could not apply the DNS-01 credential Secret for ${dnsProvider} on cluster ${clusterId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return applied;
  }

  private async applyDnsCredentialSecret(
    clusterId: string,
    kubeconfig: string,
    dnsProvider: DnsProvider,
    webhook: Dns01WebhookConfig = this.acmeCertificateService.getDns01WebhookConfig(
      dnsProvider,
    ),
  ): Promise<void> {
    const credential = await this.resolveDnsCredential(dnsProvider);
    const manifest =
      this.acmeCertificateService.generateDnsCredentialSecretManifest(
        dnsProvider,
        credential,
        webhook,
      );
    await this.kubernetesService.applyManifest(kubeconfig, manifest);

    await this.kubernetesService.waitForSecret(
      kubeconfig,
      webhook.secretName,
      'cert-manager',
    );
    this.logger.log(
      `Applied DNS-01 credential Secret for ${dnsProvider} in cert-manager namespace for cluster ${clusterId}`,
    );
  }

  /**
   * The copy Flui's own webhook reads, where the cluster has that webhook. It
   * goes beside the provider's: challenges already open still name that one,
   * and an issuer goes back to it when the webhook is gone.
   */
  private async applyFluiDnsCredentialSecret(
    clusterId: string,
    kubeconfig: string,
    dnsProvider: DnsProvider,
  ): Promise<void> {
    const webhook =
      this.acmeCertificateService.getFluiDns01WebhookConfig(dnsProvider);
    if (!webhook) return;
    const state = await readFluiDnsWebhook(this.kubernetesService, kubeconfig);
    const needed =
      state === 'available' ||
      (await this.kubernetesService.secretExists(
        kubeconfig,
        webhook.secretName,
        'cert-manager',
      ));
    if (!needed) return;
    await this.applyDnsCredentialSecret(
      clusterId,
      kubeconfig,
      dnsProvider,
      webhook,
    );
  }

  /**
   * Writes the key in use today over every copy a cluster holds, after that key
   * changed. False when the cluster holds none: a cluster without wildcard
   * certificates is not given one here.
   */
  async refreshDnsKey(
    clusterId: string,
    dnsProvider: DnsProvider,
  ): Promise<boolean> {
    if (!this.acmeCertificateService.supportsDns01(dnsProvider)) return false;
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) throw new NotFoundException(`Cluster ${clusterId} not found`);
    const kubeconfig = await this.getKubeconfig(cluster);
    let renewed = false;
    for (const webhook of this.acmeCertificateService.dns01WebhookConfigs(
      dnsProvider,
    )) {
      const held = await this.kubernetesService.secretExists(
        kubeconfig,
        webhook.secretName,
        'cert-manager',
      );
      if (!held) continue;
      await this.applyDnsCredentialSecret(
        clusterId,
        kubeconfig,
        dnsProvider,
        webhook,
      );
      renewed = true;
    }
    return renewed;
  }

  /** Reads the provider credential in the shape its cert-manager webhook expects. */
  private async resolveDnsCredential(
    dnsProvider: DnsProvider,
  ): Promise<Dns01Credential> {
    const cloudProvider = this.mapDnsProviderToCloudProvider(dnsProvider);
    const webhook =
      this.acmeCertificateService.getDns01WebhookConfig(dnsProvider);
    if (webhook.credential.kind === 'api_token') {
      const token = await dnsApiToken(this.credentialProvider, cloudProvider);
      this.warnIfAccountKey(token.source, dnsProvider);
      return { kind: 'api_token', token: token.key };
    }
    const pair = await dnsKeyPair(this.credentialProvider, cloudProvider);
    this.warnIfAccountKey(pair.source, dnsProvider);
    return {
      kind: 'access_key_pair',
      accessKey: pair.key.accessKey,
      secretKey: pair.key.secretKey,
    };
  }

  private warnIfAccountKey(
    source: 'dns' | 'account',
    dnsProvider: DnsProvider,
  ): void {
    if (source === 'account') {
      this.logger.warn(dnsAccountKeyWarning(dnsProvider));
    }
  }

  /**
   * Applies the wildcard ClusterIssuers with one dns01 solver per DNS provider
   * that can actually solve challenges, each selecting its own zones, plus the
   * http01 catch-all. A cluster whose zones span several providers needs one
   * solver each: the webhook and its credential Secret are provider-specific, so
   * a single-provider issuer drops every zone that is not on that provider.
   */
  /** Zone names of a cluster bucketed by the DNS provider that serves them. */
  private async groupZonesByProvider(
    clusterId: string,
  ): Promise<Map<DnsProvider, string[]>> {
    const byProvider = new Map<DnsProvider, string[]>();
    for (const assignment of await this.getZonesForCluster(clusterId)) {
      const dnsProvider = assignment.dnsZone?.dnsProvider;
      const zoneName = assignment.dnsZone?.zoneName;
      if (!dnsProvider || !zoneName) continue;
      byProvider.set(dnsProvider, [
        ...(byProvider.get(dnsProvider) ?? []),
        zoneName,
      ]);
    }
    return byProvider;
  }

  private answeredByFlui(
    kubeconfig: string,
    issuerName: string,
    dnsProvider: DnsProvider,
    fluiWebhook: FluiDnsWebhookState,
  ): Promise<boolean> {
    return usesFluiWebhook(
      this.kubernetesService,
      this.acmeCertificateService,
      kubeconfig,
      dnsProvider,
      fluiWebhook,
      () => this.readClusterIssuerResilient(kubeconfig, issuerName),
    );
  }

  /** Why some wildcard issuer cannot cover a provider's zones, or null when all can. */
  private async wildcardBlockReason(
    kubeconfig: string,
    dnsProvider: DnsProvider,
    fluiWebhook: FluiDnsWebhookState,
  ): Promise<string | null> {
    for (const issuerName of this.dnsIssuerNames) {
      const byFlui = await this.answeredByFlui(
        kubeconfig,
        issuerName,
        dnsProvider,
        fluiWebhook,
      );
      if (!byFlui) return this.dns01BlockReason(dnsProvider, kubeconfig);
    }
    return null;
  }

  /** The solvers one issuer can use, and why the other zones are left out. */
  private async dns01SolversFor(
    kubeconfig: string,
    issuerName: string,
    zonesByProvider: Map<DnsProvider, string[]>,
    fluiWebhook: FluiDnsWebhookState,
    blockReason: (dnsProvider: DnsProvider) => Promise<string | null>,
  ): Promise<{ solvers: Dns01SolverSpec[]; blocked: string[] }> {
    const solvers: Dns01SolverSpec[] = [];
    const blocked: string[] = [];
    for (const [dnsProvider, zoneNames] of zonesByProvider) {
      const byFlui = await this.answeredByFlui(
        kubeconfig,
        issuerName,
        dnsProvider,
        fluiWebhook,
      );
      if (byFlui) {
        solvers.push({ dnsProvider, zoneNames, fluiWebhook: true });
        continue;
      }
      const reason = await blockReason(dnsProvider);
      if (reason) {
        blocked.push(`${zoneNames.join(', ')}: ${reason}`);
        continue;
      }
      solvers.push({ dnsProvider, zoneNames });
    }
    return { solvers, blocked };
  }

  private async applyDnsClusterIssuers(
    clusterId: string,
    kubeconfig: string,
    acmeEmail: string,
  ): Promise<void> {
    const zonesByProvider = await this.groupZonesByProvider(clusterId);
    const fluiWebhook = await readFluiDnsWebhook(
      this.kubernetesService,
      kubeconfig,
    );
    const reasons = new Map<DnsProvider, Promise<string | null>>();
    const blockReason = (dnsProvider: DnsProvider) => {
      const reason =
        reasons.get(dnsProvider) ??
        this.dns01BlockReason(dnsProvider, kubeconfig);
      reasons.set(dnsProvider, reason);
      return reason;
    };

    const issuers = [];
    const excluded = new Set<string>();
    for (const provider of [
      CertificateProvider.LETS_ENCRYPT_STAGING,
      CertificateProvider.LETS_ENCRYPT,
    ]) {
      const server = this.acmeCertificateService.getAcmeServerUrl(provider);
      const name = this.acmeCertificateService.getWildcardIssuerName(server);
      const { solvers, blocked } = await this.dns01SolversFor(
        kubeconfig,
        name,
        zonesByProvider,
        fluiWebhook,
        blockReason,
      );
      if (solvers.length === 0) {
        throw new BadRequestException(
          `No DNS zone assigned to cluster ${clusterId} can solve DNS-01 challenges. ` +
            (blocked.join('; ') || 'No DNS zone is assigned to this cluster.'),
        );
      }
      blocked.forEach((zones) => excluded.add(zones));
      issuers.push({ server, name, solvers });
    }
    if (excluded.size > 0) {
      this.logger.warn(
        `[${clusterId}] wildcard issuers exclude some zones — ${[...excluded].join('; ')}`,
      );
    }

    for (const { server, name, solvers } of issuers) {
      const manifest =
        this.acmeCertificateService.generateCombinedClusterIssuerManifest({
          email: acmeEmail,
          server,
          solvers,
        });
      await this.kubernetesService.applyManifest(kubeconfig, manifest);
      const solverSummary = solvers
        .map(
          (s) =>
            `${s.dnsProvider}[${s.zoneNames.join(',')}]${s.fluiWebhook ? ' through Flui' : ''}`,
        )
        .join(' ');
      this.logger.log(
        `Applied ClusterIssuer ${name} (dns01+http01, solvers: ${solverSummary}) to cluster ${clusterId}`,
      );
    }
  }

  /**
   * Recomputes the status of every assignment of a cluster from live state.
   * Status is per zone: a wildcard zone whose DNS provider cannot solve DNS-01
   * is ERROR with an actionable message instead of being marked IN_SYNC along
   * with the zones that are actually covered.
   */
  private async refreshAssignmentStatuses(clusterId: string): Promise<void> {
    const assignments = await this.getZonesForCluster(clusterId);
    if (assignments.length === 0) return;

    let kubeconfig: string | null = null;
    let wildcardIssuers: Awaited<ReturnType<typeof this.getIssuers>> = [];
    try {
      const cluster = await this.clusterRepository.findOne({
        where: { id: clusterId },
      });
      if (cluster) kubeconfig = await this.getKubeconfig(cluster);
      const issuers = await this.getIssuers(clusterId);
      wildcardIssuers = issuers.filter((i) =>
        this.dnsIssuerNames.includes(i.name),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Could not read cluster ${clusterId} while refreshing DNS zone statuses: ${message}`,
      );
      // Leaving the status untouched left it RECONCILING with no message, for
      // as long as nobody asked again — while the route promises that a zone
      // which cannot be reconciled lands in ERROR with the reason.
      for (const assignment of assignments) {
        await this.updateReconciliationStatus(
          assignment.id,
          ReconciliationStatus.ERROR,
          `Could not read the cluster to check the DNS setup: ${message}`,
        );
      }
      return;
    }

    const fluiWebhook =
      kubeconfig && assignments.some((a) => a.wildcardCertificate)
        ? await readFluiDnsWebhook(this.kubernetesService, kubeconfig)
        : 'absent';
    for (const assignment of assignments) {
      const { status, message } = await this.assignmentStatus(
        assignment,
        kubeconfig,
        wildcardIssuers,
        fluiWebhook,
      );
      await this.updateReconciliationStatus(assignment.id, status, message);
    }
  }

  /** The status one assignment should carry, given the cluster state just read. */
  private async assignmentStatus(
    assignment: ClusterDnsZoneEntity,
    kubeconfig: string | null,
    wildcardIssuers: Awaited<ReturnType<typeof this.getIssuers>>,
    fluiWebhook: FluiDnsWebhookState,
  ): Promise<{ status: ReconciliationStatus; message?: string }> {
    if (!assignment.wildcardCertificate) {
      return { status: ReconciliationStatus.IN_SYNC };
    }

    const zoneName = assignment.dnsZone?.zoneName ?? assignment.dnsZoneId;
    const dnsProvider = assignment.dnsZone?.dnsProvider;
    const reason =
      dnsProvider && kubeconfig
        ? await this.wildcardBlockReason(kubeconfig, dnsProvider, fluiWebhook)
        : `zone ${zoneName} has no DNS provider`;
    if (reason) {
      return {
        status: ReconciliationStatus.ERROR,
        message: `Wildcard TLS unavailable for ${zoneName}: ${reason}. Per-host HTTP-01 certificates still work.`,
      };
    }

    if (wildcardIssuers.length === 0) {
      return {
        status: ReconciliationStatus.PENDING,
        message:
          'Wildcard ClusterIssuer not configured yet — set the ACME email to finish the DNS-01 setup.',
      };
    }

    if (!wildcardIssuers.some((i) => i.ready)) {
      return {
        status: ReconciliationStatus.RECONCILING,
        message:
          wildcardIssuers[0].message ??
          'Waiting for the wildcard ClusterIssuer to register with ACME',
      };
    }

    return { status: ReconciliationStatus.IN_SYNC };
  }

  private async watchIssuers(
    clusterId: string,
    kubeconfig: string,
    email: string,
    issuerNames: string[] = ['letsencrypt-staging', 'letsencrypt-production'],
  ): Promise<void> {
    const POLL_INTERVAL_MS = 5000;
    const TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes
    const startTime = Date.now();
    const readySet = new Set<string>();

    while (Date.now() - startTime < TIMEOUT_MS) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));

      for (const name of issuerNames) {
        if (readySet.has(name)) continue;

        try {
          const resource = await this.kubernetesService.getResource(
            kubeconfig,
            'ClusterIssuer',
            name,
            '',
          );

          if (!resource) continue;

          const readyCondition = resource.status?.conditions?.find(
            (c: { type: string; status: string; message?: string }) =>
              c.type === 'Ready',
          );
          const isReady = readyCondition?.status === 'True';
          const message =
            readyCondition?.message ?? 'Waiting for ACME registration';

          this.clusterDnsGateway.emitIssuerStatus(clusterId, {
            clusterId,
            issuerName: name,
            ready: isReady,
            message,
            timestamp: new Date(),
          });

          if (isReady) {
            readySet.add(name);
          }
        } catch (err) {
          this.logger.warn(
            `[${clusterId}] issuer poll error for ${name}: ${err.message}`,
          );
        }
      }

      if (readySet.size === issuerNames.length) {
        const issuers = issuerNames.map((name) => ({
          name,
          ready: true,
          email,
        }));
        // ACME registration is asynchronous: the zone statuses written when the
        // manifests were applied still say RECONCILING, and nothing else would
        // ever revisit them.
        await this.refreshAssignmentStatuses(clusterId);
        this.clusterDnsGateway.emitIssuerConfigured(clusterId, {
          clusterId,
          issuers,
          duration: Date.now() - startTime,
          timestamp: new Date(),
        });
        return;
      }
    }

    // Timeout: emit failure for any issuer that didn't become ready
    const notReady = issuerNames.filter((n) => !readySet.has(n));
    await this.refreshAssignmentStatuses(clusterId);
    this.clusterDnsGateway.emitIssuerConfigurationFailed(clusterId, {
      clusterId,
      error: `Issuers not ready after timeout: ${notReady.join(', ')}`,
      timestamp: new Date(),
    });
  }

  /** How cert-manager checks names on this cluster; with `pin`, brought in line first. */
  async acmeResolverStatus(
    clusterId: string,
    pin = false,
  ): Promise<AcmeResolversDto | null> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }
    const kubeconfig = await this.getKubeconfig(cluster);
    const changed = pin
      ? await this.acmeResolvers.ensure(clusterId, kubeconfig, { force: true })
      : false;
    return this.acmeResolversOf(kubeconfig, changed);
  }

  private async acmeResolversOf(
    kubeconfig: string,
    changed: boolean,
  ): Promise<AcmeResolversDto | null> {
    const reading = await this.acmeResolvers.read(kubeconfig).catch(() => null);
    return reading
      ? { ...reading, says: acmeResolverSentence(reading), changed }
      : null;
  }

  async getCertDiagnostics(
    clusterId: string,
    namespace?: string,
  ): Promise<CertDiagnosticsResponseDto> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }

    const kubeconfig = await this.getKubeconfig(cluster);

    // Pass undefined to list across all namespaces; pass a specific namespace to filter.
    // Certificates live in the app namespace (e.g. 'default'), NOT in 'cert-manager'.
    const [rawCerts, rawRequests, rawOrders, rawChallenges] = await Promise.all(
      [
        this.kubernetesService.listCrdResources(
          kubeconfig,
          'Certificate',
          namespace,
        ),
        this.kubernetesService.listCrdResources(
          kubeconfig,
          'CertificateRequest',
          namespace,
        ),
        this.kubernetesService.listCrdResources(kubeconfig, 'Order', namespace),
        this.kubernetesService.listCrdResources(
          kubeconfig,
          'Challenge',
          namespace,
        ),
      ],
    );

    const challenges: AcmeChallengeInfoDto[] = rawChallenges.map((r) => {
      const c = r.body ?? r;
      return {
        name: c.metadata?.name ?? '',
        dnsName: c.spec?.dnsName ?? '',
        type: c.spec?.type ?? '',
        status: c.status?.state ?? 'unknown',
        reason: c.status?.reason ?? null,
        message: (c.status?.reason as string) ?? null,
        url: c.spec?.url ?? null,
      };
    });

    const orders: AcmeOrderInfoDto[] = rawOrders.map((r) => {
      const o = r.body ?? r;
      const ownerName = o.metadata?.name ?? '';
      const orderChallenges = challenges.filter((ch) => {
        const raw = rawChallenges.find(
          (rc) => (rc.body ?? rc).metadata?.name === ch.name,
        );
        if (!raw) return false;
        const c = raw.body ?? raw;
        return c.metadata?.ownerReferences?.some(
          (ref: { name: string }) => ref.name === ownerName,
        );
      });
      return {
        name: ownerName,
        state: o.status?.state ?? 'unknown',
        reason: o.status?.reason ?? null,
        message: o.status?.failureMessage ?? null,
        failureTime: o.status?.failureTime ?? null,
        url: o.spec?.request ?? null,
        challenges: orderChallenges,
      };
    });

    const certificates: CertificateDiagnosticsDto[] = rawCerts.map((r) => {
      const cert = r.body ?? r;
      const certName: string = cert.metadata?.name ?? '';
      const readyCondition = cert.status?.conditions?.find(
        (c: { type: string }) => c.type === 'Ready',
      );

      const certRequests: CertificateRequestInfoDto[] = rawRequests
        .filter((rr) => {
          const cr = rr.body ?? rr;
          return (
            cr.metadata?.annotations?.['cert-manager.io/certificate-name'] ===
            certName
          );
        })
        .map((rr) => {
          const cr = rr.body ?? rr;
          const crName: string = cr.metadata?.name ?? '';
          const crReady = cr.status?.conditions?.find(
            (c: { type: string }) => c.type === 'Ready',
          );
          const crApproved = cr.status?.conditions?.find(
            (c: { type: string }) => c.type === 'Approved',
          );

          const matchedOrder =
            orders.find((o) => isOrderOwnedByRequest(o, rawOrders, crName)) ??
            null;

          return {
            name: crName,
            ready: crReady ? crReady.status === 'True' : null,
            reason: crReady?.reason ?? crApproved?.reason ?? null,
            message: crReady?.message ?? null,
            failureTime: cr.status?.failureTime ?? null,
            order: matchedOrder,
          };
        });

      return {
        name: certName,
        namespace:
          (cert.metadata?.namespace as string) ?? namespace ?? 'unknown',
        ready: readyCondition ? readyCondition.status === 'True' : null,
        reason: readyCondition?.reason ?? null,
        message: readyCondition?.message ?? null,
        notAfter: cert.status?.notAfter ?? null,
        renewalTime: cert.status?.renewalTime ?? null,
        requests: certRequests,
      };
    });

    return {
      clusterId,
      namespace: namespace ?? 'all',
      certificates,
      acmeResolvers: await this.acmeResolversOf(kubeconfig, false),
    };
  }

  private mapDnsProviderToCloudProvider(
    dnsProvider: DnsProvider,
  ): CloudProvider {
    if (dnsProvider === DnsProvider.HETZNER) {
      return CloudProvider.HETZNER;
    }
    if (dnsProvider === DnsProvider.SCALEWAY) {
      return CloudProvider.SCALEWAY;
    }
    throw new Error(
      `No cloud provider mapping for DNS provider "${dnsProvider}"`,
    );
  }

  private async getKubeconfig(cluster: ClusterEntity): Promise<string> {
    if (!cluster.kubeconfigEncrypted) {
      throw new Error(`Cluster ${cluster.id} has no kubeconfig`);
    }
    const kubeconfig = this.encryptionService.decrypt(
      cluster.kubeconfigEncrypted,
    );
    return this.kubernetesService.patchKubeconfigServer(kubeconfig);
  }

  private async setZoneReconciliationStatusByClusterId(
    clusterId: string,
    status: ReconciliationStatus,
    errorMessage?: string,
  ): Promise<void> {
    const assignments = await this.getZonesForCluster(clusterId);
    for (const assignment of assignments) {
      await this.updateReconciliationStatus(
        assignment.id,
        status,
        errorMessage,
      );
    }
  }

  async getSystemDnsStatus(
    clusterId: string,
  ): Promise<SystemDnsStatusResponseDto> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }

    const kubeconfig = await this.getKubeconfig(cluster);
    const authMode = await this.readAuthMode(kubeconfig);
    const isLocalMode = authMode === 'local';

    const [apiApp, webApp, zitadelApp] = await Promise.all([
      this.applicationRepository.findOne({
        where: { clusterId, slug: 'flui-api' },
      }),
      this.applicationRepository.findOne({
        where: { clusterId, slug: 'flui-web' },
      }),
      isLocalMode
        ? Promise.resolve(null)
        : this.applicationRepository.findOne({
            where: { clusterId, slug: 'zitadel' },
          }),
    ]);

    const [apiEndpoint, webEndpoint, zitadelEndpoint] = await Promise.all([
      apiApp
        ? findPlatformEndpoint(this.appEndpointRepository, apiApp.id)
        : null,
      webApp
        ? findPlatformEndpoint(this.appEndpointRepository, webApp.id)
        : null,
      zitadelApp
        ? findPlatformEndpoint(this.appEndpointRepository, zitadelApp.id)
        : null,
    ]);

    const apiProgress = this.deriveSetupProgress(apiEndpoint);
    const webProgress = this.deriveSetupProgress(webEndpoint);

    return {
      fluiApi: {
        applicationId: apiApp?.id ?? null,
        endpointId: apiEndpoint?.id ?? null,
        domain: apiEndpoint?.fqdn ?? null,
        ...apiProgress,
      },
      fluiWeb: {
        applicationId: webApp?.id ?? null,
        endpointId: webEndpoint?.id ?? null,
        domain: webEndpoint?.fqdn ?? null,
        ...webProgress,
      },
      zitadel: isLocalMode
        ? null
        : {
            applicationId: zitadelApp?.id ?? null,
            endpointId: zitadelEndpoint?.id ?? null,
            domain: zitadelEndpoint?.fqdn ?? null,
            ...this.deriveSetupProgress(zitadelEndpoint),
          },
    };
  }

  private async readAuthMode(kubeconfig: string): Promise<string> {
    try {
      const configMap = await this.kubernetesService.getResource(
        kubeconfig,
        'ConfigMap',
        'flui-api-config',
        'flui-system',
      );
      const cmBody = configMap?.body ?? configMap;
      return cmBody?.data?.['AUTH_MODE'] ?? 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private deriveSetupProgress(endpoint: AppEndpointEntity | null): {
    stagingCertConfigured: boolean;
    prodCertConfigured: boolean;
    synced: boolean;
    syncedDomain: string | null;
    lastSyncedAt: Date | null;
  } {
    if (!endpoint) {
      return {
        stagingCertConfigured: false,
        prodCertConfigured: false,
        synced: false,
        syncedDomain: null,
        lastSyncedAt: null,
      };
    }
    return {
      stagingCertConfigured:
        endpoint.certificateProvider ===
          CertificateProvider.LETS_ENCRYPT_STAGING &&
        endpoint.certificateStatus === CertificateStatus.VALID,
      prodCertConfigured:
        endpoint.certificateProvider === CertificateProvider.LETS_ENCRYPT &&
        endpoint.certificateStatus === CertificateStatus.VALID,
      synced:
        endpoint.syncedDomain !== null &&
        endpoint.syncedDomain === endpoint.fqdn,
      syncedDomain: endpoint.syncedDomain ?? null,
      lastSyncedAt: endpoint.lastSyncedAt ?? null,
    };
  }

  private async getSystemAppStatus(
    kubeconfig: string,
    ingressName: string,
    tlsSecretName: string,
    namespace: string,
  ): Promise<SystemAppDnsStatusDto> {
    try {
      const ingress = await this.kubernetesService.getResource(
        kubeconfig,
        'Ingress',
        ingressName,
        namespace,
      );
      if (!ingress) {
        return {
          domain: null,
          ingressConfigured: false,
          certConfigured: false,
          certStatus: null,
          certMessage: null,
        };
      }

      const ingressBody = ingress.body ?? ingress;
      const domain: string | null = ingressBody.spec?.rules?.[0]?.host ?? null;
      const cert = await this.kubernetesService.getResource(
        kubeconfig,
        'Certificate',
        tlsSecretName,
        namespace,
      );

      if (!cert) {
        return {
          domain,
          ingressConfigured: true,
          certConfigured: false,
          certStatus: null,
          certMessage: null,
        };
      }

      const certBody = cert.body ?? cert;
      const conditions: Array<{
        type: string;
        status: string;
        reason?: string;
        message?: string;
      }> = certBody.status?.conditions ?? [];
      const readyCondition = conditions.find((c) => c.type === 'Ready');
      const certStatus = this.mapCertificateStatusFromCondition(readyCondition);

      return {
        domain,
        ingressConfigured: true,
        certConfigured: true,
        certStatus,
        certMessage: readyCondition?.message ?? null,
      };
    } catch (err) {
      this.logger.warn(
        `Failed to get system app status for ${ingressName}: ${err.message}`,
      );
      return {
        domain: null,
        ingressConfigured: false,
        certConfigured: false,
        certStatus: null,
        certMessage: null,
      };
    }
  }

  private async getZitadelStatus(
    kubeconfig: string,
  ): Promise<SystemAppDnsStatusDto> {
    try {
      // Zitadel uses Traefik IngressRoute CRD (traefik.io/v1alpha1)
      const ingressRoute = await this.kubernetesService.getResource(
        kubeconfig,
        'IngressRoute',
        'zitadel',
        'default',
      );

      if (!ingressRoute) {
        return {
          domain: null,
          ingressConfigured: false,
          certConfigured: false,
          certStatus: null,
          certMessage: null,
        };
      }

      const ingressRouteBody = ingressRoute.body ?? ingressRoute;
      const routes: Array<{ match?: string }> =
        ingressRouteBody.spec?.routes ?? [];
      let domain: string | null = null;
      for (const route of routes) {
        const routeMatch = route.match ?? '';
        const hostMatch = /Host\(`([^`]+)`\)/.exec(routeMatch);
        if (hostMatch) {
          domain = hostMatch[1];
          break;
        }
      }

      // IngressRoute with tls:{} uses Traefik default cert — no dedicated Certificate object
      const tlsConfigured =
        ingressRouteBody.spec?.tls !== undefined &&
        ingressRouteBody.spec?.tls !== null;

      return {
        domain,
        ingressConfigured: true,
        certConfigured: tlsConfigured,
        certStatus: tlsConfigured ? CertificateStatus.VALID : null,
        certMessage: tlsConfigured
          ? 'Managed by Traefik default certificate'
          : null,
      };
    } catch (err) {
      this.logger.warn(
        `Failed to get Zitadel IngressRoute status: ${err.message}`,
      );
      return {
        domain: null,
        ingressConfigured: false,
        certConfigured: false,
        certStatus: null,
        certMessage: null,
      };
    }
  }

  private mapCertificateStatusFromCondition(readyCondition?: {
    type: string;
    status: string;
    reason?: string;
  }): CertificateStatus {
    if (!readyCondition) return CertificateStatus.PENDING;
    if (readyCondition.status === 'True') return CertificateStatus.VALID;
    if (readyCondition.reason === 'Expired') return CertificateStatus.EXPIRED;
    // DoesNotExist, Issuing, MissingData — all mean cert-manager is actively working on it
    if (
      readyCondition.reason === 'Issuing' ||
      readyCondition.reason === 'DoesNotExist' ||
      readyCondition.reason === 'MissingData' ||
      readyCondition.reason === 'InProgress'
    ) {
      return CertificateStatus.ISSUING;
    }
    return CertificateStatus.FAILED;
  }

  toResponseDto(assignment: ClusterDnsZoneEntity): ClusterDnsZoneResponseDto {
    return {
      id: assignment.id,
      clusterId: assignment.clusterId,
      dnsZoneId: assignment.dnsZoneId,
      dnsZone: assignment.dnsZone
        ? {
            id: assignment.dnsZone.id,
            providerZoneId: assignment.dnsZone.providerZoneId,
            zoneName: assignment.dnsZone.zoneName,
            dnsProvider: assignment.dnsZone.dnsProvider,
            wildcardCertificates: makesWildcards(
              assignment.dnsZone.dnsProvider,
            ),
            description: assignment.dnsZone.description,
            recordTtlSeconds: assignment.dnsZone.recordTtlSeconds,
            replicas: (assignment.dnsZone.replicas ?? []).map((r) => ({
              id: r.id,
              dnsZoneId: r.dnsZoneId,
              dnsProvider: r.dnsProvider,
              providerZoneId: r.providerZoneId,
              status: r.status,
              lastReconciledAt: r.lastReconciledAt ?? null,
              errorMessage: r.errorMessage ?? null,
              createdAt: r.createdAt,
              updatedAt: r.updatedAt,
            })),
            createdAt: assignment.dnsZone.createdAt,
            updatedAt: assignment.dnsZone.updatedAt,
          }
        : null,
      certificateProvider: assignment.certificateProvider,
      acmeEmail: assignment.acmeEmail,
      wildcardCertificate: assignment.wildcardCertificate,
      reconciliationStatus: assignment.reconciliationStatus,
      lastReconciliationAt: assignment.lastReconciliationAt,
      errorMessage: assignment.errorMessage,
      createdAt: assignment.createdAt,
      updatedAt: assignment.updatedAt,
    };
  }
}
