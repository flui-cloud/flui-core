import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import {
  OidcProviderAdminClient,
  resolveProviderHost,
} from '../../oidc/services/oidc-provider-admin.service';
import { OidcIdentityBranding } from '../../oidc/services/oidc-identity-branding.service';
import { buildSystemNipHostname } from '../../dns/utils/nip-hostname.util';
import { DashboardConfigService } from '../../platform-updates/web-config/dashboard-config.service';
import {
  IDP_AGENT_SCOPE_ROLES,
  IDP_COARSE_ROLES,
} from '../../iam/utils/idp-role-source';
import {
  LIVE_CONTROL_ORDER,
  liveControlWhere,
} from '../../infrastructure/clusters/utils/live-control-cluster.util';

const FLUI_PROJECT_NAME = 'Flui';
const FLUI_ADMIN_ROLE = 'admin';
const FLUI_OIDC_APP_NAME = 'Flui Web';
const FLUI_CLI_APP_NAME = 'Flui CLI';
const FLUI_MCP_APP_NAME = 'Flui MCP';
const FLUI_ADMIN_USERNAME_PREFIX = 'flui-admin';

/**
 * MCP agent scopes, provisioned as Flui project roles. createNativeOidcApp sets
 * accessTokenRoleAssertion, so a token minted for the Flui MCP app carries any
 * granted mcp:* role in its roles claim — which McpScopeResolver maps to scopes
 * and the credential ceiling applies on the HTTP path, without either of them
 * knowing the grant came from the provider rather than from an api_keys row.
 *
 * Derived from the catalogue rather than listed here, because listed here it
 * had already drifted: six entries against a catalogue of thirteen.
 */
const FLUI_MCP_ROLES = IDP_AGENT_SCOPE_ROLES;

/**
 * The identity roles (`IdentityRole`, read by `JwtStrategy.pickHighestRole`),
 * plus — since decision 101 — the four rungs of the IAM ladder, so that "this
 * person is a maintainer" can be stated in the provider and not only in a Flui
 * row.
 *
 * The two sets stay side by side rather than being merged. The triple below
 * decides `isAdmin` and the local `users.role` column and answers `user` when a
 * claim names nothing; the four rungs answer *nothing* when a claim names
 * nothing, which is what lets them be read as access without reinstating the
 * floor deny-by-default removed. Collapsing them would make one of those two
 * behaviours overwrite the other.
 */
const FLUI_PROJECT_ROLES: ReadonlyArray<{ key: string; displayName: string }> =
  [
    { key: 'admin', displayName: 'Administrator' },
    { key: 'user', displayName: 'User' },
    { key: 'readonly', displayName: 'Read-only / Demo' },
    ...IDP_COARSE_ROLES,
  ];

/** Frontend dev server URLs registered as additional redirect targets. */
const FLUI_WEB_DEV_ORIGINS = ['http://localhost:4200'];

/**
 * The dashboard's own address: the one the installer gave it, nip.io only for
 * an installation that never had one.
 */
function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end--;
  return url.slice(0, end);
}

const webOrigin = (
  masterIp: string,
  token?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string =>
  withoutTrailingSlashes(env.FRONTEND_URL?.trim() ?? '') ||
  `https://${buildSystemNipHostname('app', masterIp, token)}`;

export const buildWebRedirectUris = (
  masterIp: string,
  token?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string[] => [
  ...new Set([
    `${webOrigin(masterIp, token, env)}/auth/callback`,
    ...FLUI_WEB_DEV_ORIGINS.map((o) => `${o}/auth/callback`),
  ]),
];

export const buildWebPostLogoutUris = (
  masterIp: string,
  token?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string[] => {
  const base = webOrigin(masterIp, token, env);
  return [
    ...new Set([
      base,
      `${base}/login?loggedOut=true`,
      ...FLUI_WEB_DEV_ORIGINS,
      ...FLUI_WEB_DEV_ORIGINS.map((o) => `${o}/login?loggedOut=true`),
    ]),
  ];
};

export const FLUI_CLI_CALLBACK_PORTS = [8899, 8900, 8901, 8902, 8910];
export const FLUI_CLI_REDIRECT_URIS = FLUI_CLI_CALLBACK_PORTS.map(
  (p) => `http://localhost:${p}/callback`,
);

export interface OidcBootstrapResult {
  projectId: string;
  appId: string;
  clientId: string;
  cliClientId: string;
  mcpClientId?: string;
  issuer: string;
  adminGranted: boolean;
  configMapsPatched: boolean;
}

/**
 * Performs the one-time OIDC provider setup for an control cluster:
 * creates the Flui project, admin role, OIDC SPA app, grants the role to
 * flui-admin, patches flui-api-config / flui-web-config / flui-secrets and
 * triggers a rolling restart of flui-api and flui-web.
 *
 * Idempotent — every step checks for existing state before acting.
 */
@Injectable()
export class OidcBootstrapService {
  private readonly logger = new Logger(OidcBootstrapService.name);

  private cachedPublicOidc: {
    issuer?: string;
    clientId?: string;
    cliClientId?: string;
  } | null = null;

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    private readonly kubernetesService: KubernetesService,
    private readonly encryptionService: EncryptionService,
    private readonly oidcProvider: OidcProviderAdminClient,
    private readonly oidcBranding: OidcIdentityBranding,
    private readonly dashboardConfig: DashboardConfigService,
  ) {}

  /**
   * Cluster, kubeconfig, PAT and the Host header every provider admin call
   * needs — resolved once instead of in each entry point.
   *
   * For the entry points that run on an installation the bootstrap has already
   * finished. `bootstrap()` deliberately does NOT use it: it derives the domain
   * from the cluster's nip hostname because `OIDC_ISSUER` is what it is about to
   * set, and is empty until it does.
   */
  async resolveProviderContext(): Promise<{
    cluster: ClusterEntity;
    kubeconfig: string;
    pat: string;
    providerDomain: string;
    issuer: string;
  } | null> {
    const cluster = await this.clusterRepository.findOne({
      where: liveControlWhere(),
      order: LIVE_CONTROL_ORDER,
    });
    if (!cluster) return null;
    const issuer = process.env.OIDC_ISSUER ?? process.env.ZITADEL_ISSUER ?? '';
    const providerDomain = issuer.replace('https://', '');
    if (!providerDomain) return null;
    const kubeconfig = await this.getKubeconfig(cluster);
    const pat = await this.readOrInjectPat(kubeconfig);
    return { cluster, kubeconfig, pat, providerDomain, issuer };
  }

  /**
   * Idempotently creates the Flui CLI native OIDC app and stores its clientId
   * in flui-api-config. Safe to call on existing installs.
   */
  async provisionCliApp(): Promise<{ clientId: string }> {
    const ctx = await this.resolveProviderContext();
    if (!ctx) {
      throw new BadRequestException('Control cluster not registered yet');
    }
    const { kubeconfig, pat, providerDomain, issuer } = ctx;
    const project = await this.ensureProject(pat, providerDomain);
    const cliApp = await this.ensureCliApp(pat, providerDomain, project.id);
    await this.patchApiConfigMap(kubeconfig, issuer, cliApp.clientId);
    return { clientId: cliApp.clientId };
  }

  /**
   * Idempotently provisions the dedicated "Flui MCP" native OIDC app + the mcp:*
   * scope roles, and stores OIDC_MCP_CLIENT_ID in flui-api-config. Run once on
   * existing installs to enable the MCP agent surface. Unlike the bootstrap path,
   * errors here surface to the caller.
   */
  async provisionMcpApp(): Promise<{ mcpClientId: string }> {
    const ctx = await this.resolveProviderContext();
    if (!ctx) {
      throw new BadRequestException('Control cluster not registered yet');
    }
    const { kubeconfig, pat, providerDomain, issuer } = ctx;
    const project = await this.ensureProject(pat, providerDomain);
    await this.ensureMcpRoles(pat, providerDomain, project.id);
    const app = await this.ensureMcpApp(pat, providerDomain, project.id);
    process.env.OIDC_MCP_CLIENT_ID = app.clientId;
    await this.patchApiConfigMap(kubeconfig, issuer, undefined, app.clientId);
    this.logger.log(
      `MCP OIDC app provisioned: ${app.appId} (client ${app.clientId})`,
    );
    return { mcpClientId: app.clientId };
  }

  /**
   * Runs the full bootstrap against the control cluster. Caller is
   * expected to have already verified that AUTH_MODE=oidc and OIDC_ISSUER is
   * empty — this service does not re-check those conditions.
   */
  async bootstrap(): Promise<OidcBootstrapResult> {
    const cluster = await this.clusterRepository.findOne({
      where: liveControlWhere(),
      order: LIVE_CONTROL_ORDER,
    });
    if (!cluster) {
      throw new BadRequestException('Control cluster not registered yet');
    }
    if (!cluster.masterIpAddress) {
      throw new BadRequestException('Control cluster has no master IP');
    }

    const kubeconfig = await this.getKubeconfig(cluster);
    const providerDomain = resolveProviderHost(cluster);
    const issuer = `https://${providerDomain}`;

    const ready = await this.oidcProvider.isReady(providerDomain);
    if (!ready) {
      throw new BadRequestException(
        `OIDC provider not ready at ${providerDomain} — retry later`,
      );
    }

    const pat = await this.readOrInjectPat(kubeconfig);

    const userName = await this.oidcProvider.verifyPat(pat, providerDomain);
    if (!userName) {
      throw new BadRequestException('OIDC provider PAT verification failed');
    }
    this.logger.log(`Authenticated on OIDC provider as: ${userName}`);

    const project = await this.ensureProject(pat, providerDomain);
    await this.ensureRoles(pat, providerDomain, project.id);
    const app = await this.ensureOidcApp(
      pat,
      providerDomain,
      project.id,
      cluster.masterIpAddress,
      cluster.nipHostnameToken,
    );
    const patched = await this.oidcProvider.ensureRoleAssertionFlags(
      pat,
      providerDomain,
      project.id,
      app.appId,
    );
    if (patched) {
      this.logger.log(`Enabled role assertion flags on OIDC app ${app.appId}`);
    }
    const cliApp = await this.ensureCliApp(pat, providerDomain, project.id);
    const mcpClientId = await this.ensureMcpAppNonFatal(
      pat,
      providerDomain,
      project.id,
    );
    const adminGranted = await this.grantAdminRole(
      pat,
      providerDomain,
      project.id,
    );

    await this.ensureBootstrapAdmin(pat, providerDomain, project.id, cluster);

    try {
      await this.oidcBranding.ensureBranding(false, {
        pat,
        hostHeader: providerDomain,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Branding application failed (non-fatal): ${message}`);
    }

    // No restart: surface in-process so this pod serves them. A self-restart
    // here used to wipe these and race the secret patch. They come before it:
    // a rebuild signs in as soon as the secret holds the new audience.
    process.env.OIDC_ISSUER = issuer;
    process.env.OIDC_AUDIENCE = app.clientId;
    process.env.OIDC_CLI_CLIENT_ID = cliApp.clientId;
    if (mcpClientId) process.env.OIDC_MCP_CLIENT_ID = mcpClientId;
    this.cachedPublicOidc = {
      issuer,
      clientId: app.clientId,
      cliClientId: cliApp.clientId,
    };

    const configMapsPatched = await this.patchClusterConfigs(
      kubeconfig,
      cluster.id,
      {
        issuer,
        clientId: app.clientId,
        cliClientId: cliApp.clientId,
        mcpClientId,
        pat,
      },
    );

    const result: OidcBootstrapResult = {
      projectId: project.id,
      appId: app.appId,
      clientId: app.clientId,
      cliClientId: cliApp.clientId,
      mcpClientId,
      issuer,
      adminGranted,
      configMapsPatched,
    };

    this.logger.log(`OIDC bootstrap completed: ${JSON.stringify(result)}`);
    return result;
  }

  /** Public OIDC values; live-reads flui-secrets/flui-api-config when env is stale. */
  async getPublicOidcConfig(): Promise<{
    authMode: string;
    issuer?: string;
    clientId?: string;
    cliClientId?: string;
  }> {
    const authMode = process.env.AUTH_MODE ?? 'local';
    const issuer =
      process.env.OIDC_ISSUER || process.env.ZITADEL_ISSUER || undefined;
    const clientId = process.env.OIDC_AUDIENCE || undefined;
    const cliClientId = process.env.OIDC_CLI_CLIENT_ID || undefined;

    if (authMode !== 'oidc' || (clientId && cliClientId)) {
      return { authMode, issuer, clientId, cliClientId };
    }

    const live = await this.readLiveOidcClientIds();
    return {
      authMode,
      issuer: issuer || live.issuer,
      clientId: clientId || live.clientId,
      cliClientId: cliClientId || live.cliClientId,
    };
  }

  private async readLiveOidcClientIds(): Promise<{
    issuer?: string;
    clientId?: string;
    cliClientId?: string;
  }> {
    if (this.cachedPublicOidc?.clientId) return this.cachedPublicOidc;
    try {
      const cluster = await this.clusterRepository.findOne({
        where: liveControlWhere(),
        order: LIVE_CONTROL_ORDER,
      });
      if (!cluster?.kubeconfigEncrypted) return {};
      const kubeconfig = await this.getKubeconfig(cluster);
      const [secret, cm] = await Promise.all([
        this.kubernetesService.getResource(
          kubeconfig,
          'Secret',
          'flui-secrets',
          'flui-system',
        ),
        this.kubernetesService.getResource(
          kubeconfig,
          'ConfigMap',
          'flui-api-config',
          'flui-system',
        ),
      ]);
      const secretData: Record<string, string> =
        (secret?.body ?? secret)?.data ?? {};
      const cmData: Record<string, string> = (cm?.body ?? cm)?.data ?? {};
      const audience = secretData.OIDC_AUDIENCE
        ? Buffer.from(secretData.OIDC_AUDIENCE, 'base64').toString('utf8')
        : undefined;
      const live = {
        issuer: cmData.OIDC_ISSUER || undefined,
        clientId: audience || undefined,
        cliClientId: cmData.OIDC_CLI_CLIENT_ID || undefined,
      };
      if (live.clientId) this.cachedPublicOidc = live;
      return live;
    } catch (err) {
      this.logger.warn(
        `Live OIDC config read failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return {};
    }
  }

  /**
   * Reads the machine-user PAT and stores it in flui-secrets if missing.
   * Preference order: env var → PVC (first-time install).
   */
  private async readOrInjectPat(kubeconfig: string): Promise<string> {
    const envPat = process.env.ZITADEL_SERVICE_ACCOUNT_PAT;
    if (envPat && envPat.length >= 20) return envPat;

    this.logger.log('Reading OIDC provider PAT from bootstrap PVC...');
    const raw = await this.kubernetesService.readPvcFile(
      kubeconfig,
      'flui-system',
      'zitadel-bootstrap-pvc',
      '/pvc/flui-api-system.pat',
    );
    const pat = raw.trim();
    if (!pat || pat.length < 20) {
      throw new BadRequestException(
        'OIDC provider PAT file is empty — provider may still be initializing',
      );
    }

    await this.kubernetesService.patchSecret(
      kubeconfig,
      'flui-system',
      'flui-secrets',
      { ZITADEL_SERVICE_ACCOUNT_PAT: pat },
    );
    // The pod's env predates the secret patch — cache in-process so PAT
    // consumers (profile sync, SSO wiring) work without a pod restart.
    process.env.ZITADEL_SERVICE_ACCOUNT_PAT = pat;
    return pat;
  }

  private async ensureProject(
    pat: string,
    hostHeader: string,
  ): Promise<{ id: string }> {
    const existing = await this.oidcProvider.findProjectByName(
      pat,
      hostHeader,
      FLUI_PROJECT_NAME,
    );
    if (existing) {
      this.logger.log(`Flui project already exists: ${existing.id}`);
      return { id: existing.id };
    }
    const created = await this.oidcProvider.createProject(
      pat,
      hostHeader,
      FLUI_PROJECT_NAME,
    );
    this.logger.log(`Flui project created: ${created.id}`);
    return { id: created.id };
  }

  private async ensureRoles(
    pat: string,
    hostHeader: string,
    projectId: string,
  ): Promise<void> {
    await this.ensureProjectRoles(
      pat,
      hostHeader,
      projectId,
      FLUI_PROJECT_ROLES,
    );
  }

  /**
   * Creates whichever of `wanted` the project does not already carry.
   *
   * One search, then only the creates. It used to be one search per role, which
   * on the full vocabulary — three identity roles, four rungs, thirteen agent
   * scopes — would be twenty searches to discover that nothing is missing.
   */
  private async ensureProjectRoles(
    pat: string,
    hostHeader: string,
    projectId: string,
    wanted: ReadonlyArray<{ key: string; displayName: string }>,
  ): Promise<number> {
    const present = await this.oidcProvider.listRoleKeys(
      pat,
      hostHeader,
      projectId,
    );
    let created = 0;
    for (const role of wanted) {
      if (present.has(role.key)) continue;
      await this.oidcProvider.createRole(
        pat,
        hostHeader,
        projectId,
        role.key,
        role.displayName,
      );
      created += 1;
      this.logger.log(`Role '${role.key}' created on project ${projectId}`);
    }
    return created;
  }

  /**
   * Brings an already-bootstrapped provider up to the vocabulary this build
   * knows about, and nothing else.
   *
   * It exists because `bootstrap()` runs exactly once — the seeder skips it the
   * moment `OIDC_AUDIENCE` is set — so a role added to the model after an
   * installation was created would never appear in its provider, and an
   * operator would be looking for a rung that is simply not there. Additive by
   * construction: it creates what is missing and never deletes, so a role
   * somebody added by hand survives, and so does a Flui role that a later build
   * stops using.
   *
   * Never fatal. The provider being unreachable at boot is an outage of the
   * *second* source of role, not of the product: Flui's own bindings still
   * resolve, and `AUTH_MODE=local` never reaches this at all.
   */
  async reconcileProjectRoles(): Promise<{ created: number } | null> {
    if ((process.env.AUTH_MODE ?? '').toLowerCase() !== 'oidc') return null;
    const ctx = await this.resolveProviderContext();
    if (!ctx) return null;
    const { pat, providerDomain } = ctx;
    const project = await this.ensureProject(pat, providerDomain);
    const created = await this.ensureProjectRoles(
      pat,
      providerDomain,
      project.id,
      [...FLUI_PROJECT_ROLES, ...FLUI_MCP_ROLES],
    );
    if (created > 0) {
      this.logger.log(
        `Provider project roles reconciled: ${created} created on ${project.id}`,
      );
    }
    return { created };
  }

  /** The dashboard's sign-in app, able to renew a session on an installation made before that existed. */
  async reconcileDashboardSignIn(): Promise<boolean> {
    if ((process.env.AUTH_MODE ?? '').toLowerCase() !== 'oidc') return false;
    const ctx = await this.resolveProviderContext();
    if (!ctx) return false;
    const { pat, providerDomain } = ctx;
    const project = await this.ensureProject(pat, providerDomain);
    const app = await this.oidcProvider.findOidcAppByName(
      pat,
      providerDomain,
      project.id,
      FLUI_OIDC_APP_NAME,
    );
    if (!app) return false;
    return this.oidcProvider.ensureRefreshGrant(
      pat,
      providerDomain,
      project.id,
      app.appId,
    );
  }

  /** Re-applies the identity provider branding when its version hash no longer matches the one recorded there. */
  async reconcileBranding(): Promise<boolean> {
    if ((process.env.AUTH_MODE ?? '').toLowerCase() !== 'oidc') return false;
    const ctx = await this.resolveProviderContext();
    if (!ctx) return false;
    return this.oidcBranding.ensureBranding(false, {
      pat: ctx.pat,
      hostHeader: ctx.providerDomain,
    });
  }

  private async ensureOidcApp(
    pat: string,
    hostHeader: string,
    projectId: string,
    masterIp: string,
    token?: string | null,
  ): Promise<{ appId: string; clientId: string }> {
    const desiredRedirects = buildWebRedirectUris(masterIp, token);
    const desiredPostLogout = buildWebPostLogoutUris(masterIp, token);

    const existing = await this.oidcProvider.findOidcAppByName(
      pat,
      hostHeader,
      projectId,
      FLUI_OIDC_APP_NAME,
    );
    if (existing) {
      const missingRedirects = desiredRedirects.filter(
        (u) => !existing.redirectUris.includes(u),
      );
      const missingPostLogout = desiredPostLogout.filter(
        (u) => !existing.postLogoutRedirectUris.includes(u),
      );
      if (missingRedirects.length || missingPostLogout.length) {
        await this.oidcProvider.updateOidcAppUris(pat, hostHeader, existing, {
          redirectUris: [...existing.redirectUris, ...missingRedirects],
          postLogoutRedirectUris: [
            ...existing.postLogoutRedirectUris,
            ...missingPostLogout,
          ],
        });
        this.logger.log(
          `OIDC web app URIs updated: +redirects=[${missingRedirects.join(', ')}] +postLogout=[${missingPostLogout.join(', ')}]`,
        );
      } else {
        this.logger.log(
          `OIDC app already exists: ${existing.appId} (client ${existing.clientId})`,
        );
      }
      return { appId: existing.appId, clientId: existing.clientId };
    }
    const created = await this.oidcProvider.createOidcApp(
      pat,
      hostHeader,
      projectId,
      {
        name: FLUI_OIDC_APP_NAME,
        redirectUris: desiredRedirects,
        postLogoutRedirectUris: desiredPostLogout,
      },
    );
    this.logger.log(
      `OIDC app created: ${created.appId} (client ${created.clientId})`,
    );
    return { appId: created.appId, clientId: created.clientId };
  }

  private async ensureCliApp(
    pat: string,
    hostHeader: string,
    projectId: string,
  ): Promise<{ appId: string; clientId: string }> {
    const existing = await this.oidcProvider.findOidcAppByName(
      pat,
      hostHeader,
      projectId,
      FLUI_CLI_APP_NAME,
    );
    if (existing) {
      this.logger.log(
        `CLI OIDC app already exists: ${existing.appId} (client ${existing.clientId})`,
      );
      const missingUris = FLUI_CLI_REDIRECT_URIS.filter(
        (u) => !existing.redirectUris.includes(u),
      );
      if (missingUris.length > 0) {
        await this.oidcProvider.updateOidcAppUris(pat, hostHeader, existing, {
          redirectUris: [...existing.redirectUris, ...missingUris],
          postLogoutRedirectUris: existing.postLogoutRedirectUris,
        });
        this.logger.log(
          `CLI OIDC app redirect URIs updated: added ${missingUris.join(', ')}`,
        );
      }
      return { appId: existing.appId, clientId: existing.clientId };
    }
    const created = await this.oidcProvider.createNativeOidcApp(
      pat,
      hostHeader,
      projectId,
      FLUI_CLI_APP_NAME,
      FLUI_CLI_REDIRECT_URIS,
    );
    this.logger.log(
      `CLI OIDC app created: ${created.appId} (client ${created.clientId})`,
    );
    return { appId: created.appId, clientId: created.clientId };
  }

  /**
   * Provisions the dedicated "Flui MCP" native app + mcp:* scope roles. Kept
   * non-fatal: a failure here must never block the core OIDC bootstrap, since the
   * MCP surface is optional. Returns the app's clientId, or undefined on failure.
   */
  private async ensureMcpAppNonFatal(
    pat: string,
    hostHeader: string,
    projectId: string,
  ): Promise<string | undefined> {
    try {
      await this.ensureMcpRoles(pat, hostHeader, projectId);
      const app = await this.ensureMcpApp(pat, hostHeader, projectId);
      this.logger.log(
        `MCP OIDC app ready: ${app.appId} (client ${app.clientId})`,
      );
      return app.clientId;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`MCP app provisioning skipped (non-fatal): ${message}`);
      return undefined;
    }
  }

  private async ensureMcpRoles(
    pat: string,
    hostHeader: string,
    projectId: string,
  ): Promise<void> {
    await this.ensureProjectRoles(pat, hostHeader, projectId, FLUI_MCP_ROLES);
  }

  private async ensureMcpApp(
    pat: string,
    hostHeader: string,
    projectId: string,
  ): Promise<{ appId: string; clientId: string }> {
    const existing = await this.oidcProvider.findOidcAppByName(
      pat,
      hostHeader,
      projectId,
      FLUI_MCP_APP_NAME,
    );
    if (existing) {
      const missingUris = FLUI_CLI_REDIRECT_URIS.filter(
        (u) => !existing.redirectUris.includes(u),
      );
      if (missingUris.length > 0) {
        await this.oidcProvider.updateOidcAppUris(pat, hostHeader, existing, {
          redirectUris: [...existing.redirectUris, ...missingUris],
          postLogoutRedirectUris: existing.postLogoutRedirectUris,
        });
      }
      return { appId: existing.appId, clientId: existing.clientId };
    }
    const created = await this.oidcProvider.createNativeOidcApp(
      pat,
      hostHeader,
      projectId,
      FLUI_MCP_APP_NAME,
      FLUI_CLI_REDIRECT_URIS,
    );
    return { appId: created.appId, clientId: created.clientId };
  }

  private async grantAdminRole(
    pat: string,
    hostHeader: string,
    projectId: string,
  ): Promise<boolean> {
    try {
      const user = await this.oidcProvider.findUserByUsername(
        pat,
        hostHeader,
        FLUI_ADMIN_USERNAME_PREFIX,
      );
      if (!user) {
        this.logger.warn(`flui-admin user not found — skipping role grant`);
        return false;
      }
      await this.oidcProvider.grantUserRole(
        pat,
        hostHeader,
        user.id,
        projectId,
        [FLUI_ADMIN_ROLE],
      );
      this.logger.log(`Admin role granted to ${user.userName} (${user.id})`);
      return true;
    } catch (err) {
      this.logger.warn(`Could not grant admin role: ${err.message}`);
      return false;
    }
  }

  /**
   * Provisions the operational admin user on the OIDC provider using the
   * ADMIN_EMAIL / ADMIN_PASSWORD env vars injected from the K8s flui-secrets.
   * The same credentials power local-mode auth, so `flui env credentials`
   * shows a single admin login regardless of mode.
   *
   * The provider's autogenerated IAM_OWNER user is left untouched as a
   * recovery account.
   */
  private async ensureBootstrapAdmin(
    pat: string,
    hostHeader: string,
    projectId: string,
    _cluster: ClusterEntity,
  ): Promise<void> {
    const email = process.env.ADMIN_EMAIL || 'admin@flui.cloud';
    const password = process.env.ADMIN_PASSWORD;

    if (!password) {
      this.logger.warn(
        'Skipping bootstrap admin creation: ADMIN_PASSWORD env var is not set',
      );
      return;
    }

    try {
      const existing = await this.oidcProvider.findUserByEmail(
        pat,
        hostHeader,
        email,
      );
      if (existing) {
        await this.oidcProvider.grantUserRole(
          pat,
          hostHeader,
          existing.id,
          projectId,
          [FLUI_ADMIN_ROLE],
        );
        this.logger.log(
          `Bootstrap admin already exists on OIDC provider: ${email} — admin grant ensured`,
        );
        return;
      }

      const created = await this.oidcProvider.createHumanUser(pat, hostHeader, {
        userName: email,
        email,
        firstName: 'Flui',
        lastName: 'Admin',
        initialPassword: password,
        passwordChangeRequired: true,
      });
      await this.oidcProvider.grantUserRole(
        pat,
        hostHeader,
        created.id,
        projectId,
        [FLUI_ADMIN_ROLE],
      );
      this.logger.log(
        `Bootstrap admin created on OIDC provider: ${email} (id=${created.id}) — password change required at first login`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Failed to ensure bootstrap admin on OIDC provider: ${message}`,
      );
    }
  }

  private async patchClusterConfigs(
    kubeconfig: string,
    clusterId: string,
    data: {
      issuer: string;
      clientId: string;
      cliClientId: string;
      mcpClientId?: string;
      pat: string;
    },
  ): Promise<boolean> {
    try {
      await this.kubernetesService.patchSecret(
        kubeconfig,
        'flui-system',
        'flui-secrets',
        {
          OIDC_AUDIENCE: data.clientId,
          ZITADEL_SERVICE_ACCOUNT_PAT: data.pat,
        },
      );
      await this.patchApiConfigMap(
        kubeconfig,
        data.issuer,
        data.cliClientId,
        data.mcpClientId,
      );
      await this.patchWebConfigMap(
        kubeconfig,
        clusterId,
        data.issuer,
        data.clientId,
      );
      return true;
    } catch (err) {
      this.logger.error(`Failed to patch cluster configs: ${err.message}`);
      return false;
    }
  }

  private async patchApiConfigMap(
    kubeconfig: string,
    issuer: string,
    cliClientId?: string,
    mcpClientId?: string,
  ): Promise<void> {
    const cm = await this.kubernetesService.getResource(
      kubeconfig,
      'ConfigMap',
      'flui-api-config',
      'flui-system',
    );
    const body = cm?.body ?? cm;
    if (!body) throw new Error('flui-api-config ConfigMap not found');
    const data: Record<string, string | null> = {
      AUTH_MODE: 'oidc',
      OIDC_ISSUER: issuer,
      // Must use the public URL: the OIDC provider rejects /oauth/v2/keys when Host doesn't match its external domain.
      OIDC_JWKS_URI: `${issuer.replace(/\/+$/, '')}/oauth/v2/keys`,
      ZITADEL_ISSUER: null,
      ZITADEL_JWKS_URI: null,
    };
    if (cliClientId) data.OIDC_CLI_CLIENT_ID = cliClientId;
    if (mcpClientId) data.OIDC_MCP_CLIENT_ID = mcpClientId;
    await this.kubernetesService.patchConfigMapData(
      kubeconfig,
      'flui-api-config',
      'flui-system',
      data,
    );
  }

  private async patchWebConfigMap(
    kubeconfig: string,
    clusterId: string,
    issuer: string,
    clientId: string,
  ): Promise<void> {
    const update = await this.dashboardConfig.update(
      kubeconfig,
      clusterId,
      (config) => {
        config.authMode = 'oidc';
        config.oidcIssuer = issuer;
        config.oidcClientId = clientId;
      },
    );
    if (!update) throw new Error('flui-web-config ConfigMap not found');
  }

  private async getKubeconfig(cluster: ClusterEntity): Promise<string> {
    if (!cluster.kubeconfigEncrypted) {
      throw new BadRequestException(
        `Cluster ${cluster.id} has no kubeconfig stored`,
      );
    }
    const kubeconfig = this.encryptionService.decrypt(
      cluster.kubeconfigEncrypted,
    );
    return this.kubernetesService.patchKubeconfigServer(kubeconfig);
  }
}
