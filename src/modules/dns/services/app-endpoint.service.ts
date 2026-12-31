import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
  forwardRef,
} from '@nestjs/common';
import { In, Not, IsNull, QueryFailedError, Repository } from 'typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { AppEndpointEntity } from '../entities/app-endpoint.entity';
import { SanCertificateEntity } from '../entities/san-certificate.entity';
import {
  ClusterEntity,
  isControlClusterType,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { ClusterDnsZoneEntity } from '../entities/cluster-dns-zone.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  readEndpointFailure,
  withoutEndpointFailure,
} from '../../applications/utils/endpoint-failure.util';
import { CreateAppEndpointDto } from '../dto/create-app-endpoint.dto';
import { UpdateAppEndpointDto } from '../dto/update-app-endpoint.dto';
import { AppEndpointResponseDto } from '../dto/app-endpoint-response.dto';
import { ReconciliationStatus } from '../../infrastructure/shared/enums/reconciliation-status.enum';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { ApplicationExposure } from '../../applications/enums/application-exposure.enum';
import { ApplicationCategory } from '../../applications/enums/application-category.enum';
import { SYSTEM_HOSTNAME_APPS } from '../utils/system-hostnames.util';
import { EndpointType } from '../enums/endpoint-type.enum';
import { HostnameMode } from '../enums/hostname-mode.enum';
import { ClusterDnsZoneService } from './cluster-dns-zone.service';
import { EndpointModeResolverService } from './endpoint-mode-resolver.service';
import { ClusterAuthzInstallRepository } from '../../authz/repositories/cluster-authz-install.repository';
import {
  forwardAuthPlacement,
  gatewayForwardAuthAddress,
} from '../utils/gateway-forward-auth-address.util';
import { internalHostingNotAvailableException } from '../constants/internal-hosting-error';
import { CertificateProvider } from '../../providers/enums/certificate-provider.enum';
import { DnsRecordType } from '../../providers/interfaces/dns-provider.interface';
import { CertificateStatus } from '../../providers/interfaces/certificate-provider.interface';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { EndpointGatewayConfig } from '../interfaces/endpoint-gateway-config.interface';
import { EndpointHostGuardService } from './endpoint-host-guard.service';
import { TenancySubdomainService } from './tenancy-subdomain.service';
import { SandboxSubdomainService } from './sandbox-subdomain.service';
import { EndpointDiagnosisService } from '../../scaling/services/endpoint-diagnosis.service';
import { leadsToPrivateNetwork } from '../utils/nip-hostname.util';
import { certificatePhaseOf } from '../utils/certificate-phase.core';
import {
  mayShareHost,
  normalizeRoutePath,
} from '../utils/route-host-sharing.util';
import { sameSpace } from '../../stacks/core/stack-instance-names.core';
import { assertMayChangeAddresses } from '../../stacks/stack-errors';

/** An application's primary endpoint, hostname together with whether it serves. */
export interface PrimaryEndpointState {
  fqdn: string;
  reconciliationStatus: ReconciliationStatus;
  errorMessage: string | null;
  /**
   * The certificate in front of that hostname, or null when the endpoint never
   * reported one — which is the state of every endpoint that predates this
   * field and of every endpoint that was never asked for TLS. Reconciliation
   * says IN_SYNC as soon as the DNS record and the Ingress are applied, which
   * is *before* an ACME order finishes, so this is the only thing that can tell
   * a hostname that answers `https://` from one that will in a few minutes.
   */
  certificateStatus: CertificateStatus | null;
}

@Injectable()
export class AppEndpointService {
  private readonly logger = new Logger(AppEndpointService.name);

  constructor(
    @InjectRepository(AppEndpointEntity)
    private readonly endpointRepository: Repository<AppEndpointEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    @InjectRepository(ClusterDnsZoneEntity)
    private readonly clusterDnsZoneRepository: Repository<ClusterDnsZoneEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applicationRepository: Repository<ApplicationEntity>,
    @InjectRepository(SanCertificateEntity)
    private readonly sanCertificateRepository: Repository<SanCertificateEntity>,
    private readonly kubernetesService: KubernetesService,
    private readonly encryptionService: EncryptionService,
    private readonly clusterDnsZoneService: ClusterDnsZoneService,
    private readonly endpointModeResolver: EndpointModeResolverService,
    private readonly authzInstallRepo: ClusterAuthzInstallRepository,
    private readonly hostGuard: EndpointHostGuardService,
    private readonly tenancySubdomains: TenancySubdomainService,
    private readonly sandboxSubdomains: SandboxSubdomainService,
    @Inject(forwardRef(() => EndpointDiagnosisService))
    private readonly endpointDiagnosisService: EndpointDiagnosisService,
  ) {}

  /**
   * Creates an `endpointType: INTERNAL` row for an `exposure=internal`
   * application. fqdn is derived (`<slug>.internal.<zoneName>`); the DNS
   * record is NOT per-app (the cluster-wide `*.internal.<zone>` wildcard
   * covers it); the certificate is emitted on-demand by cert-manager via
   * the wildcard DNS01 issuer at reconciliation time.
   *
   * Caller is responsible for triggering reconciliation
   * (`appEndpointReconciliationService.reconcile(endpoint.id)`) — keeping
   * that out of here avoids the circular dependency.
   */
  async createInternalEndpoint(
    application: ApplicationEntity,
  ): Promise<AppEndpointEntity> {
    assertMayChangeAddresses(application);
    const cluster = await this.clusterRepository.findOne({
      where: { id: application.clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${application.clusterId} not found`);
    }
    const status = await this.clusterDnsZoneService.getInternalHostingStatus(
      application.clusterId,
    );
    if (!status.ready) {
      throw new BadRequestException(
        `Cannot create internal endpoint: cluster ${application.clusterId} is not internal-ready (missing: ${status.missing.join(', ')})`,
      );
    }
    const assignment = await this.clusterDnsZoneService.getZoneAssignment(
      application.clusterId,
    );
    const wildcardIssuer =
      await this.clusterDnsZoneService.resolveWildcardIssuer(
        application.clusterId,
      );
    const fqdn = `${application.slug}.internal.${assignment.dnsZone.zoneName}`;
    const existing = await this.endpointRepository.findOne({
      where: {
        applicationId: application.id,
        endpointType: EndpointType.INTERNAL,
      },
    });
    if (existing) {
      this.logger.log(
        `Internal endpoint already exists for application ${application.id} (${fqdn}) — skipping create`,
      );
      return existing;
    }
    const endpoint = this.endpointRepository.create({
      clusterId: application.clusterId,
      applicationId: application.id,
      clusterDnsZoneId: assignment.id,
      endpointType: EndpointType.INTERNAL,
      fqdn,
      // Override entity default (IP) — internal FQDNs are under the cluster zone, not nip.io.
      hostnameMode: HostnameMode.DOMAIN,
      serviceName: application.name,
      k8sServiceName:
        application.sourceType === ApplicationSourceType.RAW_MANIFEST
          ? application.slug
          : `${application.slug}-svc`,
      k8sNamespace: application.k8sNamespace,
      k8sServicePort: await this.resolveServicePort(cluster, application),
      dnsRecordType: DnsRecordType.A,
      certificateProvider:
        wildcardIssuer?.certificateProvider ?? CertificateProvider.LETS_ENCRYPT,
      certificateRequired: true,
      reconciliationStatus: ReconciliationStatus.PENDING,
    });
    return this.endpointRepository.save(endpoint);
  }

  /** `gatewayConfig` is on the row from the first moment: added later, the address could be served without it. */
  async createEndpoint(
    clusterId: string,
    dto: CreateAppEndpointDto,
    gatewayConfig?: EndpointGatewayConfig | null,
  ): Promise<AppEndpointEntity> {
    this.logger.log(
      `Creating endpoint for application ${dto.applicationId} on cluster ${clusterId}`,
    );

    const { cluster, application } = await this.loadClusterApplication(
      clusterId,
      dto.applicationId,
    );
    assertMayChangeAddresses(application);
    await this.assertNoSecondPlatformEndpoint(application);

    if (
      this.requestedEndpointType(dto, application) === EndpointType.INTERNAL
    ) {
      await this.assertInternalHostingReady(clusterId, cluster);
      // Reuse the canonical internal-endpoint creator (same logic as the
      // initial app-creation path), so the DTO route and the implicit route
      // produce identical rows.
      return this.createInternalEndpoint(application);
    }

    const endpointType = EndpointType.PUBLIC;

    const clusterDnsZone = await this.loadRequestedClusterDnsZone(
      dto.clusterDnsZoneId,
      application,
    );
    const tenancySubdomain = await this.activeTenancySubdomain(
      cluster,
      application,
      clusterDnsZone,
    );

    const resolved = this.endpointModeResolver.resolve({
      cluster,
      clusterDnsZone,
      wildcardEnabled: !!clusterDnsZone?.wildcardCertificate,
      requestedFqdn: dto.fqdn,
      requestedCertChallenge: dto.certChallenge,
      requestedHostnameMode: dto.hostnameMode,
      slug: application.slug ?? application.name,
      tenancySubdomain,
    });
    const fqdn = this.normalizeFqdn(resolved.fqdn);

    // Named or derived: a derived name is built from a slug the caller chose,
    // so it can spell a host already served from another namespace just as
    // well as a name typed in full.
    const routePath = normalizeRoutePath(gatewayConfig?.path ?? dto.routePath);
    await this.assertHostAvailable(cluster, application, fqdn, routePath);

    const sanCertificateId = dto.sanCertificateId
      ? await this.resolveSanCertificateId(
          dto.sanCertificateId,
          clusterId,
          fqdn,
        )
      : null;

    const endpoint = this.endpointRepository.create({
      clusterId,
      applicationId: application.id,
      clusterDnsZoneId: dto.clusterDnsZoneId ?? null,
      endpointType,
      fqdn,
      routePath,
      serviceName: application.name,
      // System apps (RAW_MANIFEST) already have a K8s Service named after their slug.
      // User apps follow the ${slug}-svc convention created by the manifest generator.
      k8sServiceName:
        application.sourceType === ApplicationSourceType.RAW_MANIFEST
          ? application.slug
          : `${application.slug}-svc`,
      k8sNamespace: application.k8sNamespace,
      k8sServicePort: await this.resolveServicePort(cluster, application),
      dnsRecordType: DnsRecordType.A,
      certificateProvider: dto.certificateProvider ?? null,
      certificateRequired: dto.certificateRequired ?? true,
      certChallenge: resolved.certChallenge,
      hostnameMode: resolved.hostnameMode,
      sanCertificateId,
      ...(gatewayConfig ? { gatewayConfig } : {}),
      reconciliationStatus: ReconciliationStatus.PENDING,
    });

    const saved = await this.saveNewEndpoint(endpoint, fqdn, routePath);
    await this.retractEndpointFailure(application, saved);
    return saved;
  }

  private async loadClusterApplication(
    clusterId: string,
    applicationId: string,
  ): Promise<{ cluster: ClusterEntity; application: ApplicationEntity }> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }

    const application = await this.applicationRepository.findOne({
      where: { id: applicationId },
    });
    if (!application) {
      throw new NotFoundException(`Application ${applicationId} not found`);
    }
    if (application.clusterId !== clusterId) {
      throw new BadRequestException(
        `Application ${applicationId} does not belong to cluster ${clusterId}`,
      );
    }
    return { cluster, application };
  }

  /**
   * Explicit dto.endpointType wins; otherwise fall back to the application's
   * exposure (back-compat).
   */
  private requestedEndpointType(
    dto: CreateAppEndpointDto,
    application: ApplicationEntity,
  ): EndpointType {
    return (
      dto.endpointType ??
      (application.exposure === ApplicationExposure.INTERNAL
        ? EndpointType.INTERNAL
        : EndpointType.PUBLIC)
    );
  }

  private async assertInternalHostingReady(
    clusterId: string,
    cluster: ClusterEntity,
  ): Promise<void> {
    // Gate 1: cluster must support internal hosting (DNS zone + wildcard issuer).
    const status =
      await this.clusterDnsZoneService.getInternalHostingStatus(clusterId);
    if (!status.ready) {
      throw internalHostingNotAvailableException(clusterId, status.missing);
    }
    // Gate 2: something on the cluster must check the sign-in, or an
    // "internal" endpoint would expose a private app to the internet.
    const relayRunning =
      !!(await this.authzInstallRepo.findRunningForCluster(clusterId));
    const signInCheck = gatewayForwardAuthAddress(
      clusterId,
      forwardAuthPlacement(
        isControlClusterType(cluster.clusterType),
        relayRunning,
      ),
    );
    if (!signInCheck) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'AUTH_PROXY_NOT_RUNNING',
        message: `Cluster "${cluster.name}" has no running Auth Proxy. Internal apps on a cluster other than the control need the Flui Auth Proxy installed and running there. Install it from /infrastructure/auth-proxy and try again.`,
        clusterId,
      });
    }
  }

  private async loadRequestedClusterDnsZone(
    clusterDnsZoneId: string | undefined,
    application: ApplicationEntity,
  ): Promise<ClusterDnsZoneEntity | null> {
    if (!clusterDnsZoneId) return null;
    const clusterDnsZone = await this.clusterDnsZoneRepository.findOne({
      where: { id: clusterDnsZoneId },
      relations: ['dnsZone'],
    });
    if (clusterDnsZone?.clusterId !== application.clusterId) {
      throw new NotFoundException(
        `Cluster DNS zone ${clusterDnsZoneId} not found`,
      );
    }
    return clusterDnsZone;
  }

  /**
   * Only when there is already a valid certificate for that name — otherwise
   * the shared `<cluster>.<zone>`, which is covered and works. A hostname is
   * written once and lived with, so a name whose certificate is still being
   * ordered is a link that shows a warning for as long as the order takes and
   * a name nobody can move afterwards.
   *
   * The installation-wide `<label>.<zone>` comes first because it is the
   * decided shape; the per-tenancy name below it is excluded by decision and
   * off — see `SandboxSubdomainService`.
   */
  private async activeTenancySubdomain(
    cluster: ClusterEntity,
    application: ApplicationEntity,
    clusterDnsZone: ClusterDnsZoneEntity | null,
  ): Promise<string | null> {
    const zoneName = clusterDnsZone?.dnsZone?.zoneName;
    if (!zoneName) return null;
    return (
      (await this.sandboxSubdomains.activeSubdomain(
        cluster,
        application.k8sNamespace,
        zoneName,
      )) ??
      (await this.tenancySubdomains.activeSubdomain(
        cluster,
        application.k8sNamespace,
        zoneName,
      ))
    );
  }

  private async assertHostAvailable(
    cluster: ClusterEntity,
    application: ApplicationEntity,
    fqdn: string,
    routePath: string,
  ): Promise<void> {
    const siblings = await this.endpointRepository.find({
      where: { fqdn },
      relations: ['application'],
    });
    if (siblings.length > 0) {
      this.assertHostShareable(siblings, application, fqdn, routePath);
    } else {
      await this.hostGuard.assertClaimable(
        cluster,
        application.k8sNamespace,
        fqdn,
      );
    }
  }

  private async saveNewEndpoint(
    endpoint: AppEndpointEntity,
    fqdn: string,
    routePath: string,
  ): Promise<AppEndpointEntity> {
    try {
      return await this.endpointRepository.save(endpoint);
    } catch (err) {
      if (this.isUniqueFqdnViolation(err)) {
        throw new ConflictException({
          statusCode: 409,
          error: 'endpoint_fqdn_conflict',
          message: `${fqdn}${routePath === '/' ? '' : routePath} is already in use`,
          fqdn,
        });
      }
      throw err;
    }
  }

  /**
   * The application now has the endpoint whose absence failed its deploy, so
   * the recorded reason is no longer true — and a reason left behind would
   * keep the app reading as failed for good. The diagnosis is retracted
   * unconditionally: it is what a person reads on the dashboard, and
   * clearing only the marker left it claiming "nobody can reach it" about an
   * application this very call just made reachable.
   */
  private async retractEndpointFailure(
    application: ApplicationEntity,
    saved: AppEndpointEntity,
  ): Promise<void> {
    if (readEndpointFailure(application.metadata)) {
      await this.applicationRepository.update(application.id, {
        metadata: withoutEndpointFailure(application.metadata),
      });
    }
    try {
      await this.endpointDiagnosisService.resolve(application.id);
    } catch (err) {
      this.logger.warn(
        `Endpoint ${saved.fqdn} created, but the "no endpoint" diagnosis for application ${application.id} could not be resolved: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * The dashboard, API and sign-in configuration follow the one domain
   * endpoint of each platform application; a second one would leave them
   * reading either. The install address (IP mode) stays beside it as the way
   * back in, so it does not count.
   */
  private async assertNoSecondPlatformEndpoint(
    application: ApplicationEntity,
  ): Promise<void> {
    const isPlatformApp =
      application.category === ApplicationCategory.SYSTEM &&
      (SYSTEM_HOSTNAME_APPS as readonly string[]).includes(application.slug);
    if (!isPlatformApp) return;
    const existing = await this.endpointRepository.findOne({
      where: {
        applicationId: application.id,
        hostnameMode: HostnameMode.DOMAIN,
      },
      order: { createdAt: 'DESC' },
    });
    if (!existing) return;
    throw new ConflictException({
      statusCode: 409,
      error: 'platform_endpoint_exists',
      message: `${application.slug} already has the address ${existing.fqdn}. Change that address instead of adding a second one (PUT /endpoints/${existing.id} with the new fqdn).`,
      endpointId: existing.id,
      fqdn: existing.fqdn,
    });
  }

  private async resolveSanCertificateId(
    sanCertificateId: string,
    clusterId: string,
    fqdn: string,
  ): Promise<string> {
    const san = await this.sanCertificateRepository.findOne({
      where: { id: sanCertificateId },
    });
    if (!san) {
      throw new NotFoundException(
        `SAN certificate ${sanCertificateId} not found`,
      );
    }
    if (san.clusterId !== clusterId) {
      throw new BadRequestException(
        `SAN certificate ${sanCertificateId} belongs to a different cluster`,
      );
    }
    if (!san.dnsNames.includes(fqdn)) {
      throw new BadRequestException(
        `fqdn "${fqdn}" is not part of SAN certificate ${sanCertificateId} (dnsNames: ${san.dnsNames.join(', ')})`,
      );
    }
    return san.id;
  }

  normalizeFqdn(fqdn: string): string {
    return fqdn.trim().toLowerCase();
  }

  /**
   * A second route on a host already in use: allowed for the host's own
   * project, on a path nobody on the host answers for yet.
   */
  private assertHostShareable(
    siblings: AppEndpointEntity[],
    application: ApplicationEntity,
    fqdn: string,
    routePath: string,
  ): void {
    assertOneSpace(siblings, application, fqdn);
    const foreign = siblings.some(
      (s) => !s.application || !mayShareHost(s.application, application),
    );
    if (foreign) {
      throw new ConflictException({
        statusCode: 409,
        error: 'endpoint_fqdn_conflict',
        message: `${fqdn} is already in use by an application of another project`,
        fqdn,
      });
    }
    const samePath = siblings.find((s) => (s.routePath ?? '/') === routePath);
    if (samePath) {
      throw new ConflictException({
        statusCode: 409,
        error: 'endpoint_path_conflict',
        message:
          `${fqdn}${routePath === '/' ? '' : routePath} already routes to ` +
          `${samePath.application?.name ?? 'another application'}. Choose another path.`,
        fqdn,
        routePath,
      });
    }
  }

  /** A new name for an address asks what creating one asks, and shares nothing. */
  async assertMayRename(id: string, fqdn: string): Promise<void> {
    if (!(await this.isFqdnAvailable(fqdn))) {
      throw new ConflictException(
        `${fqdn} is already used by another endpoint.`,
      );
    }
    const endpoint = await this.getEndpoint(id);
    const cluster = await this.clusterRepository.findOne({
      where: { id: endpoint.clusterId },
    });
    if (!cluster) {
      throw new NotFoundException(`Cluster ${endpoint.clusterId} not found`);
    }
    await this.hostGuard.assertClaimable(cluster, endpoint.k8sNamespace, fqdn);
  }

  /** The other endpoints answering on the same host, on other paths. */
  async otherRoutesOnHost(endpoint: {
    id: string;
    fqdn: string;
  }): Promise<AppEndpointEntity[]> {
    const all = await this.endpointRepository.find({
      where: { fqdn: endpoint.fqdn },
    });
    return all.filter((e) => e.id !== endpoint.id);
  }

  async isFqdnAvailable(fqdn: string): Promise<boolean> {
    return !(await this.isFqdnTaken(this.normalizeFqdn(fqdn)));
  }

  private async isFqdnTaken(fqdn: string): Promise<boolean> {
    const existing = await this.endpointRepository.findOne({
      where: { fqdn },
      select: ['id'],
    });
    return !!existing;
  }

  private isUniqueFqdnViolation(err: unknown): boolean {
    if (!(err instanceof QueryFailedError)) return false;
    const driverError = (
      err as QueryFailedError & {
        driverError?: { code?: string; constraint?: string };
      }
    ).driverError;
    return driverError?.code === '23505';
  }

  async listEndpoints(clusterId: string): Promise<AppEndpointEntity[]> {
    return await this.endpointRepository.find({
      where: { clusterId },
      relations: ['clusterDnsZone', 'clusterDnsZone.dnsZone'],
    });
  }

  /**
   * Endpoints sitting in one certificate state, across every cluster. Used by
   * the sweep that moves `issuing` along: cert-manager never announces that an
   * order finished, so something has to go and look, and the set worth looking
   * at is exactly this one.
   */
  async listByCertificateStatus(
    certificateStatus: CertificateStatus,
  ): Promise<AppEndpointEntity[]> {
    return await this.endpointRepository.find({
      where: { certificateStatus, certificateRequired: true },
    });
  }

  /** A person asked again: the hour of waiting for the name starts over. */
  async restartCertificateDeferral(id: string): Promise<void> {
    await this.endpointRepository.update(id, {
      certificateDeferredSince: null,
    });
  }

  /** Endpoints whose certificate waits for their name to be published. */
  async listCertificateDeferred(): Promise<AppEndpointEntity[]> {
    return await this.endpointRepository.find({
      where: {
        certificateStatus: CertificateStatus.PENDING,
        certificateRequired: true,
        certificateDeferredSince: Not(IsNull()),
      },
    });
  }

  async listByApplicationId(
    applicationId: string,
  ): Promise<AppEndpointEntity[]> {
    return await this.endpointRepository.find({
      where: { applicationId },
      relations: ['cluster', 'clusterDnsZone', 'clusterDnsZone.dnsZone'],
    });
  }

  async listByNamespace(
    clusterId: string,
    k8sNamespace: string,
  ): Promise<AppEndpointEntity[]> {
    return await this.endpointRepository.find({
      where: { clusterId, k8sNamespace },
      relations: ['cluster', 'clusterDnsZone', 'clusterDnsZone.dnsZone'],
    });
  }

  /**
   * Of the given candidate hostnames, return those that are real app endpoint fqdns —
   * the source of truth used to tell a genuine app URL from a model-fabricated one.
   */
  async existingFqdns(hosts: string[]): Promise<string[]> {
    if (hosts.length === 0) return [];
    const rows = await this.endpointRepository.find({
      where: { fqdn: In(hosts) },
      select: ['fqdn'],
    });
    return rows.map((r) => r.fqdn);
  }

  /**
   * Resolve the primary endpoint of several applications in one query — used to
   * attach the real public URL to app listings without an N+1 lookup. Maps each
   * applicationId to its first endpoint; ids with no endpoint are absent.
   *
   * The reconciliation state travels with the hostname on purpose: an fqdn exists
   * from the moment the row is inserted, long before anything serves it, so a
   * caller that reads the hostname alone cannot tell a live URL from a dead one.
   */
  async mapPrimaryEndpoints(
    applicationIds: string[],
  ): Promise<Map<string, PrimaryEndpointState>> {
    if (applicationIds.length === 0) return new Map();
    const endpoints = await this.endpointRepository.find({
      where: { applicationId: In(applicationIds) },
    });
    const byApp = new Map<string, PrimaryEndpointState>();
    for (const endpoint of endpoints) {
      if (endpoint.fqdn && !byApp.has(endpoint.applicationId)) {
        byApp.set(endpoint.applicationId, {
          fqdn: endpoint.fqdn,
          reconciliationStatus: endpoint.reconciliationStatus,
          errorMessage: endpoint.errorMessage ?? null,
          certificateStatus: endpoint.certificateStatus ?? null,
        });
      }
    }
    return byApp;
  }

  async getEndpoint(id: string): Promise<AppEndpointEntity> {
    const endpoint = await this.endpointRepository.findOne({
      where: { id },
      relations: ['cluster', 'clusterDnsZone', 'clusterDnsZone.dnsZone'],
    });

    if (!endpoint) {
      throw new NotFoundException(`App endpoint ${id} not found`);
    }

    return endpoint;
  }

  async updateEndpoint(
    id: string,
    dto: UpdateAppEndpointDto,
  ): Promise<AppEndpointEntity> {
    const endpoint = await this.getEndpoint(id);

    if (dto.fqdn !== undefined) endpoint.fqdn = dto.fqdn;
    if (dto.certificateRequired !== undefined)
      endpoint.certificateRequired = dto.certificateRequired;
    if (dto.certificateProvider !== undefined)
      endpoint.certificateProvider = dto.certificateProvider;
    if (dto.hostnameMode !== undefined) {
      endpoint.hostnameMode = dto.hostnameMode;
      endpoint.reconciliationStatus = ReconciliationStatus.DRIFT;
    }
    if (dto.certChallenge !== undefined) {
      endpoint.certChallenge = dto.certChallenge;
      endpoint.reconciliationStatus = ReconciliationStatus.DRIFT;
    }

    if (dto.clusterDnsZoneId !== undefined) {
      if (dto.clusterDnsZoneId === null) {
        endpoint.clusterDnsZoneId = null;
      } else {
        const zone = await this.clusterDnsZoneRepository.findOne({
          where: { id: dto.clusterDnsZoneId },
        });
        if (!zone) {
          throw new NotFoundException(
            `Cluster DNS zone ${dto.clusterDnsZoneId} not found`,
          );
        }
        endpoint.clusterDnsZoneId = dto.clusterDnsZoneId;
      }

      endpoint.reconciliationStatus = ReconciliationStatus.DRIFT;
    }

    return await this.endpointRepository.save(endpoint);
  }

  async deleteEndpoint(id: string): Promise<void> {
    const endpoint = await this.getEndpoint(id);
    await this.endpointRepository.remove(endpoint);
    this.logger.log(`Deleted app endpoint ${id} (${endpoint.fqdn})`);
  }

  async markDrift(id: string): Promise<void> {
    await this.endpointRepository.update(id, {
      reconciliationStatus: ReconciliationStatus.DRIFT,
    });
  }

  /** Whether a route that was taken down for answering strangers may be put back. */
  async markClosed(id: string, closedAt: Date | null): Promise<void> {
    await this.endpointRepository.update(id, { closedAt });
  }

  async clearDnsRecord(id: string): Promise<void> {
    await this.endpointRepository.update(id, {
      dnsRecordId: null,
      dnsRecordValue: null,
    });
  }

  /**
   * Replace the endpoint's gateway policies (null clears them). Marks the
   * endpoint DRIFT — the caller triggers reconciliation to compile the config
   * into Traefik Middlewares and refresh the Ingress.
   */
  async updateGatewayConfig(
    id: string,
    gatewayConfig: EndpointGatewayConfig | null,
  ): Promise<AppEndpointEntity> {
    const endpoint = await this.getEndpoint(id);
    const routePath = normalizeRoutePath(gatewayConfig?.path);
    if (routePath !== normalizeRoutePath(endpoint.routePath)) {
      await this.assertPathInSpace(endpoint);
    }
    endpoint.gatewayConfig = gatewayConfig;
    endpoint.routePath = routePath;
    endpoint.reconciliationStatus = ReconciliationStatus.DRIFT;
    try {
      return await this.endpointRepository.save(endpoint);
    } catch (err) {
      if (this.isUniqueFqdnViolation(err)) {
        throw new ConflictException({
          statusCode: 409,
          error: 'endpoint_path_conflict',
          message: `${endpoint.fqdn}${endpoint.routePath} already routes to another application. Choose another path.`,
        });
      }
      throw err;
    }
  }

  private async assertPathInSpace(endpoint: AppEndpointEntity): Promise<void> {
    const onHost = await this.endpointRepository.find({
      where: { fqdn: endpoint.fqdn },
      relations: ['application'],
    });
    const own = onHost.find((e) => e.id === endpoint.id)?.application;
    assertOneSpace(
      onHost.filter((e) => e.id !== endpoint.id),
      own,
      endpoint.fqdn,
    );
  }

  async setWildcardBinding(
    id: string,
    wildcardCertificateId: string | null,
    tlsSecretName: string | null,
  ): Promise<void> {
    await this.endpointRepository.update(id, {
      wildcardCertificateId,
      tlsSecretName,
    });
  }

  async setSanBinding(
    id: string,
    sanCertificateId: string | null,
    tlsSecretName: string | null,
  ): Promise<void> {
    await this.endpointRepository.update(id, {
      sanCertificateId,
      tlsSecretName,
    });
  }

  async updateCertificateStatus(
    id: string,
    status: CertificateStatus,
    message: string | null,
  ): Promise<void> {
    await this.endpointRepository.update(id, {
      certificateStatus: status,
      certificateMessage: message,
    });
  }

  async updateReconciliationStatus(
    id: string,
    status: ReconciliationStatus,
    errorMessage?: string,
  ): Promise<AppEndpointEntity> {
    const endpoint = await this.getEndpoint(id);

    endpoint.reconciliationStatus = status;
    endpoint.errorMessage = errorMessage ?? null;

    if (
      status === ReconciliationStatus.IN_SYNC ||
      status === ReconciliationStatus.ERROR
    ) {
      endpoint.lastReconciliationAt = new Date();
    }

    return await this.endpointRepository.save(endpoint);
  }

  async markReconciliationComplete(
    id: string,
    dnsRecordId?: string,
    dnsRecordValue?: string,
    certificateStatus?: CertificateStatus,
    // Null clears it. A reconcile that found nothing wrong must be able to
    // withdraw what an earlier one said, or the row reads `valid` while still
    // telling the operator to go configure what is already configured.
    certificateMessage?: string | null,
    certificateExpiresAt?: Date,
    certificateDeferredSince?: Date | null,
  ): Promise<AppEndpointEntity> {
    const endpoint = await this.getEndpoint(id);

    endpoint.reconciliationStatus = ReconciliationStatus.IN_SYNC;
    endpoint.lastReconciliationAt = new Date();
    endpoint.errorMessage = null;

    if (dnsRecordId !== undefined) endpoint.dnsRecordId = dnsRecordId;
    if (dnsRecordValue !== undefined) endpoint.dnsRecordValue = dnsRecordValue;
    if (certificateStatus !== undefined)
      endpoint.certificateStatus = certificateStatus;
    if (certificateMessage !== undefined)
      endpoint.certificateMessage = certificateMessage as never;
    if (certificateExpiresAt !== undefined)
      endpoint.certificateExpiresAt = certificateExpiresAt;
    if (certificateDeferredSince !== undefined)
      endpoint.certificateDeferredSince = certificateDeferredSince;

    return await this.endpointRepository.save(endpoint);
  }

  toResponseDto(endpoint: AppEndpointEntity): AppEndpointResponseDto {
    return {
      id: endpoint.id,
      clusterId: endpoint.clusterId,
      applicationId: endpoint.applicationId,
      clusterDnsZoneId: endpoint.clusterDnsZoneId,
      endpointType: endpoint.endpointType ?? EndpointType.PUBLIC,
      hostnameMode: endpoint.hostnameMode,
      certChallenge: endpoint.certChallenge,
      fqdn: endpoint.fqdn,
      serviceName: endpoint.serviceName,
      k8sServiceName: endpoint.k8sServiceName,
      k8sNamespace: endpoint.k8sNamespace,
      k8sServicePort: endpoint.k8sServicePort,
      dnsRecordType: endpoint.dnsRecordType,
      dnsRecordValue: endpoint.dnsRecordValue,
      dnsRecordId: endpoint.dnsRecordId,
      certificateRequired: endpoint.certificateRequired,
      certificateProvider: endpoint.certificateProvider,
      tlsEnabled:
        endpoint.certificateRequired &&
        endpoint.certificateStatus === CertificateStatus.VALID,
      certificateStatus: endpoint.certificateStatus,
      certificateMessage: endpoint.certificateMessage,
      certificatePhase: phaseOf(endpoint),
      certificateExpiresAt: endpoint.certificateExpiresAt,
      reconciliationStatus: endpoint.reconciliationStatus,
      lastReconciliationAt: endpoint.lastReconciliationAt,
      errorMessage: endpoint.errorMessage,
      metadata: endpoint.metadata,
      gatewayConfig: endpoint.gatewayConfig ?? null,
      createdAt: endpoint.createdAt,
      updatedAt: endpoint.updatedAt,
    };
  }

  private async resolveServicePort(
    cluster: ClusterEntity,
    application: ApplicationEntity,
  ): Promise<number> {
    // Use the port stored on the application entity (set at creation time from user input or railpack).
    // The K8s Service is created asynchronously, so we cannot rely on it being present yet.
    if (application.port) {
      return application.port;
    }

    // Fallback: read from live K8s Service (for apps created before the port field was populated)
    if (!cluster.kubeconfigEncrypted) {
      throw new BadRequestException(
        `Cluster ${cluster.id} has no kubeconfig — cannot resolve service port`,
      );
    }

    const kubeconfig = this.kubernetesService.patchKubeconfigServer(
      this.encryptionService.decrypt(cluster.kubeconfigEncrypted),
    );
    const svcName = `${application.slug}-svc`;
    const svc = await this.kubernetesService.getResource(
      kubeconfig,
      'Service',
      svcName,
      application.k8sNamespace,
    );

    const port: number | undefined = svc?.spec?.ports?.[0]?.port;

    if (!port) {
      throw new BadRequestException(
        `Could not resolve port for application "${application.slug}": no port configured and K8s Service "${svcName}" not found or has no ports`,
      );
    }

    return port;
  }
}

export function phaseOf(endpoint: AppEndpointEntity) {
  return certificatePhaseOf({
    certificateRequired: !!endpoint.certificateRequired,
    certificateStatus: endpoint.certificateStatus ?? null,
    certificateMessage: endpoint.certificateMessage ?? null,
    certificateDeferredSince: endpoint.certificateDeferredSince ?? null,
    sharedCertificate:
      !!endpoint.wildcardCertificateId || !!endpoint.sanCertificateId,
    privateAddress: leadsToPrivateNetwork(endpoint.fqdn ?? ''),
  });
}

function assertOneSpace(
  siblings: AppEndpointEntity[],
  application: ApplicationEntity | undefined,
  fqdn: string,
): void {
  if (siblings.every((s) => sameSpace(s.application, application))) return;
  throw new ConflictException({
    statusCode: 409,
    error: 'endpoint_fqdn_conflict',
    message: `${fqdn} is already in use, and a temporary instance shares an address only between its own applications.`,
    fqdn,
  });
}
