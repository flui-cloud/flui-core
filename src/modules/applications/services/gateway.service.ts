import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ApplicationsRepository } from '../repositories/applications.repository';
import { ApplicationAccessService } from './application-access.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ApplicationEntity } from '../entities/application.entity';
import {
  AppEndpointService,
  phaseOf,
} from '../../dns/services/app-endpoint.service';
import { AppEndpointReconciliationService } from '../../dns/services/app-endpoint-reconciliation.service';
import { GatewayMiddlewareCompilerService } from '../../dns/services/gateway-middleware-compiler.service';
import { ClusterDnsZoneService } from '../../dns/services/cluster-dns-zone.service';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import { EndpointGatewayConfig } from '../../dns/interfaces/endpoint-gateway-config.interface';
import { CertificateStatus } from '../../providers/interfaces/certificate-provider.interface';
import {
  AddGatewayRouteDto,
  ClusterGatewayRouteDto,
  CompiledGatewayRouteDto,
  GatewayRouteDto,
  GatewayRouteSyncDto,
  GatewayStatusDto,
  SetGatewayPolicyDto,
} from '../dto/gateway-route.dto';
import { ReconciliationStatus } from '../../infrastructure/shared/enums/reconciliation-status.enum';
import { assertMayChangeAddresses } from '../../stacks/stack-errors';

/**
 * App-scoped gateway control plane. Routes ARE the app's endpoints: an app
 * with no gateway config keeps exactly today's default behavior (one route
 * per endpoint, auto TLS, no policies). Policies are stored on the endpoint
 * and compiled to Traefik CRDs by the endpoint reconciler.
 */
@Injectable()
export class GatewayService {
  private readonly logger = new Logger(GatewayService.name);

  constructor(
    private readonly applicationsRepository: ApplicationsRepository,
    private readonly appEndpointService: AppEndpointService,
    private readonly reconciliationService: AppEndpointReconciliationService,
    private readonly gatewayCompiler: GatewayMiddlewareCompilerService,
    private readonly clusterDnsZoneService: ClusterDnsZoneService,
    private readonly applicationAccess: ApplicationAccessService,
  ) {}

  async listRoutes(appId: string): Promise<GatewayRouteDto[]> {
    await this.getApp(appId);
    const endpoints = await this.appEndpointService.listByApplicationId(appId);
    return endpoints
      .map((e) => this.toRouteDto(e))
      .sort((a, b) => a.host.localeCompare(b.host));
  }

  async addRoute(
    appId: string,
    dto: AddGatewayRouteDto,
  ): Promise<GatewayRouteDto> {
    const app = await this.getApp(appId);
    assertMayChangeAddresses(app);

    const clusterDnsZoneId =
      dto.clusterDnsZoneId ??
      (await this.matchZoneForHost(app.clusterId, dto.host));

    const endpoint = await this.appEndpointService.createEndpoint(
      app.clusterId,
      {
        applicationId: app.id,
        fqdn: dto.host,
        routePath: dto.path,
        clusterDnsZoneId: clusterDnsZoneId ?? undefined,
        certificateRequired: dto.certificateRequired ?? true,
      },
    );

    const config = this.buildConfig(dto);
    if (config?.auth?.sso) {
      const created = await this.appEndpointService.getEndpoint(endpoint.id);
      const problem = await this.signInCheckProblem(created);
      if (problem) {
        await this.appEndpointService.deleteEndpoint(endpoint.id);
        throw new BadRequestException({
          code: 'SIGN_IN_CHECK_UNAVAILABLE',
          message: problem,
        });
      }
    }
    const withConfig = config
      ? await this.appEndpointService.updateGatewayConfig(endpoint.id, config)
      : endpoint;

    this.reconcileInBackground(withConfig.id);
    return this.toRouteDto(withConfig);
  }

  async setPolicy(
    appId: string,
    endpointId: string,
    dto: SetGatewayPolicyDto,
  ): Promise<GatewayRouteDto> {
    const endpoint = await this.getOwnedEndpoint(appId, endpointId);

    if (dto.path !== undefined || dto.auth !== undefined) {
      assertMayChangeAddresses(await this.getApp(appId));
    }

    const current: EndpointGatewayConfig = { ...endpoint.gatewayConfig };
    if (dto.path !== undefined) current.path = dto.path ?? undefined;
    if (dto.auth !== undefined) current.auth = dto.auth ?? undefined;
    if (current.auth?.sso && !endpoint.gatewayConfig?.auth?.sso) {
      const problem = await this.signInCheckProblem(endpoint);
      if (problem) {
        throw new BadRequestException({
          code: 'SIGN_IN_CHECK_UNAVAILABLE',
          message: problem,
        });
      }
    }
    if (dto.rateLimit !== undefined)
      current.rateLimit = dto.rateLimit ?? undefined;
    if (dto.allowIps !== undefined)
      current.allowIps = dto.allowIps?.length ? dto.allowIps : undefined;

    const next = this.isEmptyConfig(current) ? null : current;
    const updated = await this.appEndpointService.updateGatewayConfig(
      endpointId,
      next,
    );

    this.reconcileInBackground(endpointId);
    return this.toRouteDto(updated);
  }

  async removeRoute(
    appId: string,
    endpointId: string,
  ): Promise<{ clusterCleaned: boolean }> {
    await this.getOwnedEndpoint(appId, endpointId);
    assertMayChangeAddresses(await this.getApp(appId));
    const cleaned =
      await this.reconciliationService.deleteEndpointResources(endpointId);
    await this.appEndpointService.deleteEndpoint(endpointId);
    return cleaned;
  }

  async reconcileRoute(
    appId: string,
    endpointId: string,
  ): Promise<GatewayRouteSyncDto> {
    await this.getOwnedEndpoint(appId, endpointId);
    const sync = await this.reconciliationService.syncEndpoint(endpointId);
    const endpoint = await this.appEndpointService.getEndpoint(endpointId);
    return { ...this.toRouteDto(endpoint), sync };
  }

  async status(appId: string): Promise<GatewayStatusDto> {
    const routes = await this.listRoutes(appId);
    return {
      total: routes.length,
      synced: routes.filter(
        (r) => r.reconciliationStatus === ReconciliationStatus.IN_SYNC,
      ).length,
      routes,
    };
  }

  /**
   * Every route on the cluster the caller may see, with its owning app.
   *
   * It used to be every route full stop, to any authenticated principal: the
   * hostname, the service, the access policy and the owning application of every
   * tenant on the installation. The view is worth having — it is how you find a
   * hostname collision — so it is scoped rather than closed, through the same
   * resolution that decides which applications a person may read.
   *
   * A route with no owning application is infrastructure's own; only an
   * administrator sees those, since no application grant can reach them.
   */
  async listClusterRoutes(
    clusterId: string,
    user?: AuthenticatedUser,
  ): Promise<ClusterGatewayRouteDto[]> {
    const endpoints = await this.appEndpointService.listEndpoints(clusterId);
    const apps = await this.applicationsRepository.findByClusterId(clusterId);

    if (!user) return [];
    const readable = await this.applicationAccess.filterReadable(user, apps);
    const appById = new Map(readable.map((a) => [a.id, a]));

    return endpoints
      .filter((e) =>
        e.applicationId ? appById.has(e.applicationId) : Boolean(user.isAdmin),
      )
      .map((e) => {
        const app = e.applicationId ? appById.get(e.applicationId) : undefined;
        return {
          ...this.toRouteDto(e),
          applicationName: app?.name ?? null,
          applicationSlug: app?.slug ?? null,
        };
      })
      .sort((a, b) => a.host.localeCompare(b.host));
  }

  /**
   * Compiled-CRD preview of a route's policies — what the reconciler will
   * apply, without applying it.
   */
  async compiledRoute(
    appId: string,
    endpointId: string,
  ): Promise<CompiledGatewayRouteDto> {
    const endpoint = await this.getOwnedEndpoint(appId, endpointId);
    // Preview must not fail closed: show a placeholder when unresolved.
    const address = endpoint.cluster
      ? await this.reconciliationService.resolveGatewayForwardAuthAddress(
          endpoint,
          endpoint.cluster,
        )
      : undefined;
    const compiled = this.gatewayCompiler.compile(
      endpoint,
      endpoint.gatewayConfig,
      address ?? '<no sign-in check available on this cluster>',
    );
    return {
      endpointId,
      path: compiled.path,
      middlewares: compiled.middlewares.map((m) => ({
        name: m.name,
        manifest: m.manifest,
      })),
      middlewareAnnotation: compiled.refs.join(','),
    };
  }

  // ── Internal helpers ───────────────────────────────────────────────────

  private async getApp(appId: string): Promise<ApplicationEntity> {
    const app = await this.applicationsRepository.findById(appId);
    if (!app) throw new NotFoundException(`Application ${appId} not found`);
    return app;
  }

  /**
   * Why a route on this cluster cannot ask for a Flui sign-in, or null when
   * it can — said before the policy is saved, not discovered by a reconcile
   * that then leaves the route closed.
   */
  private async signInCheckProblem(
    endpoint: AppEndpointEntity,
  ): Promise<string | null> {
    if (!endpoint.cluster) return null;
    const address =
      await this.reconciliationService.resolveGatewayForwardAuthAddress(
        endpoint,
        endpoint.cluster,
      );
    if (address) return null;
    return `Sign-in cannot be required on cluster "${endpoint.cluster.name}" yet: install the Flui Auth Proxy on it first.`;
  }

  private async getOwnedEndpoint(
    appId: string,
    endpointId: string,
  ): Promise<AppEndpointEntity> {
    await this.getApp(appId);
    const endpoint = await this.appEndpointService.getEndpoint(endpointId);
    if (endpoint.applicationId !== appId) {
      throw new BadRequestException(
        `Route ${endpointId} does not belong to application ${appId}`,
      );
    }
    return endpoint;
  }

  private async matchZoneForHost(
    clusterId: string,
    host: string,
  ): Promise<string | null> {
    const zones =
      await this.clusterDnsZoneService.getZonesForCluster(clusterId);
    const lower = host.toLowerCase();
    const match = zones.find((z) =>
      z.dnsZone?.zoneName
        ? lower === z.dnsZone.zoneName.toLowerCase() ||
          lower.endsWith(`.${z.dnsZone.zoneName.toLowerCase()}`)
        : false,
    );
    return match?.id ?? null;
  }

  private buildConfig(dto: AddGatewayRouteDto): EndpointGatewayConfig | null {
    const config: EndpointGatewayConfig = {};
    if (dto.path) config.path = dto.path;
    if (dto.auth) config.auth = dto.auth;
    if (dto.rateLimit) config.rateLimit = dto.rateLimit;
    if (dto.allowIps?.length) config.allowIps = dto.allowIps;
    return this.isEmptyConfig(config) ? null : config;
  }

  private isEmptyConfig(config: EndpointGatewayConfig): boolean {
    return (
      (!config.path || config.path === '/') &&
      !config.auth &&
      !config.rateLimit &&
      !config.allowIps?.length
    );
  }

  /**
   * Reconciliation is fire-and-forget: it can legitimately take minutes (DNS
   * propagation gate before cert issuance), so mutations return immediately
   * and surfaces read per-route `reconciliationStatus` — synced / reconciling
   * / error — for the honest async story.
   */
  private reconcileInBackground(endpointId: string): void {
    this.reconciliationService.reconcile(endpointId).catch((err) => {
      this.logger.error(
        `Background reconcile failed for endpoint ${endpointId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  private toRouteDto(endpoint: AppEndpointEntity): GatewayRouteDto {
    const config = endpoint.gatewayConfig;
    return {
      endpointId: endpoint.id,
      host: endpoint.fqdn,
      path: this.gatewayCompiler.normalizePath(config?.path),
      applicationId: endpoint.applicationId,
      service: `${endpoint.k8sServiceName}:${endpoint.k8sServicePort}`,
      endpointType: endpoint.endpointType,
      tlsEnabled:
        endpoint.certificateRequired &&
        endpoint.certificateStatus === CertificateStatus.VALID,
      certificateStatus: endpoint.certificateStatus ?? null,
      certificatePhase: phaseOf(endpoint),
      auth: config?.auth ?? null,
      rateLimit: config?.rateLimit ?? null,
      allowIps: config?.allowIps ?? null,
      reconciliationStatus: endpoint.reconciliationStatus,
      errorMessage: endpoint.errorMessage ?? null,
    };
  }
}
