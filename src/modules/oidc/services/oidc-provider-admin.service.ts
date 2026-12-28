import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { buildSystemNipHostname } from '../../dns/utils/nip-hostname.util';
import { firstValueFrom } from 'rxjs';

const DEFAULT_INTERNAL_URL =
  'http://zitadel.flui-system.svc.cluster.local:8080';

const IDP_OWNER_TYPE_ORG = 'IDP_OWNER_TYPE_ORG';

export function resolveProviderBaseUrl(): string {
  return (
    process.env.OIDC_PROVIDER_ADMIN_URL ||
    process.env.OIDC_PROVIDER_INTERNAL_URL ||
    DEFAULT_INTERNAL_URL
  );
}

/**
 * The public host people reach the provider at. The provider builds the links
 * in its emails from the Host of the request that triggered them.
 */
export function resolveProviderPublicHost(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (env.OIDC_ISSUER || env.ZITADEL_ISSUER || '')
    .trim()
    .replace(/^https?:\/\//, '')
    .split('/')[0];
}

/**
 * The issuer names the provider on an installation born on a domain; nip.io is
 * only the fallback for one that has never had an issuer set.
 */
export function resolveProviderHost(
  cluster: { masterIpAddress?: string; nipHostnameToken?: string | null },
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    resolveProviderPublicHost(env) ||
    buildSystemNipHostname(
      'auth',
      cluster.masterIpAddress ?? '',
      cluster.nipHostnameToken,
    )
  );
}

export function resolveProviderJwksUri(): string {
  return `${resolveProviderBaseUrl()}/oauth/v2/keys`;
}

export interface OidcApp {
  appId: string;
  projectId: string;
  clientId: string;
  clientSecret?: string;
  redirectUris: string[];
  postLogoutRedirectUris: string[];
}

export interface OidcProject {
  id: string;
  name: string;
}

export interface OidcRole {
  key: string;
}

export interface OidcUser {
  id: string;
  userName: string;
  email?: string;
  /** True only when the provider says the address was proven. */
  emailVerified?: boolean;
  firstName?: string;
  lastName?: string;
  state?: string;
  /** A service identity, not a person: the API's own, or an agent's. */
  isMachine?: boolean;
}

export interface LoginPolicy {
  isDefault: boolean;
  allowRegister: boolean;
  allowExternalIdp: boolean;
  idpIds: string[];
  /** Every writable field as the provider returned it, to send back unchanged. */
  settings: Record<string, unknown>;
  /** What may be asked after the password. The provider takes them only with a new policy. */
  factors: { secondFactors: string[]; multiFactors: string[] };
}

const SECOND_FACTORS_MARK = 'flui.sign-in.second-factors';

const SECOND_FACTORS = [
  { path: 'second_factors', type: 'SECOND_FACTOR_TYPE_OTP' },
  { path: 'second_factors', type: 'SECOND_FACTOR_TYPE_U2F' },
  { path: 'multi_factors', type: 'MULTI_FACTOR_TYPE_U2F_WITH_VERIFICATION' },
];

const LOGIN_POLICY_READ_ONLY = new Set([
  'details',
  'isDefault',
  'idps',
  'secondFactors',
  'multiFactors',
]);

export function policySettings(
  policy: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(policy).filter(([key]) => !LOGIN_POLICY_READ_ONLY.has(key)),
  );
}

export type SocialIdentityProviderKind = 'github' | 'google';

export interface SocialIdentityProviderParams {
  name: string;
  clientId: string;
  clientSecret: string;
}

function socialProviderBody(
  kind: SocialIdentityProviderKind,
  params: SocialIdentityProviderParams,
): Record<string, unknown> {
  return {
    name: params.name,
    clientId: params.clientId,
    clientSecret: params.clientSecret,
    scopes: kind === 'github' ? ['read:user', 'user:email'] : [],
    providerOptions: {
      isLinkingAllowed: false,
      isCreationAllowed: true,
      isAutoCreation: true,
      isAutoUpdate: true,
    },
  };
}

export interface OidcUserGrant {
  grantId: string;
  projectId: string;
  roleKeys: string[];
}

export interface OidcLabelPolicy {
  isDefault: boolean;
  primaryColor?: string;
  primaryColorDark?: string;
  backgroundColor?: string;
  backgroundColorDark?: string;
  warnColor?: string;
  warnColorDark?: string;
  fontColor?: string;
  fontColorDark?: string;
  logoUrl?: string;
  logoUrlDark?: string;
  iconUrl?: string;
  iconUrlDark?: string;
  hideLoginNameSuffix?: boolean;
  disableWatermark?: boolean;
}

export type BrandingAssetKind =
  | 'logo-light'
  | 'logo-dark'
  | 'icon-light'
  | 'icon-dark';

// Zitadel v4.15.0 internal/api/assets/generator/asset.yaml: Org label policy, `/dark` for HasDarkMode.
export const BRANDING_ASSET_PATHS: Record<BrandingAssetKind, string> = {
  'logo-light': '/assets/v1/org/policy/label/logo',
  'logo-dark': '/assets/v1/org/policy/label/logo/dark',
  'icon-light': '/assets/v1/org/policy/label/icon',
  'icon-dark': '/assets/v1/org/policy/label/icon/dark',
};

function isUnchangedPolicyError(err: unknown): boolean {
  const data = (err as { response?: { data?: { message?: string } } }).response
    ?.data;
  return /NotChanged|not (been )?changed|Org-8nfSr/i.test(data?.message ?? '');
}

/** A non-human identity on the provider — one agent, one login of its own. */
export interface OidcMachineUser {
  id: string;
  userName: string;
  name?: string;
}

/** The credential a machine user authenticates with, returned exactly once. */
export interface OidcMachineSecret {
  clientId: string;
  clientSecret: string;
}

export interface CreateHumanUserParams {
  userName: string;
  email: string;
  firstName: string;
  lastName: string;
  initialPassword?: string;
  passwordChangeRequired?: boolean;
  isEmailVerified?: boolean;
}

/**
 * Admin API client for the bundled OIDC identity provider (currently Zitadel).
 * Kept behind a generic name so the implementation can be swapped later
 * without touching callers.
 */
const REFRESH_GRANT = 'OIDC_GRANT_TYPE_REFRESH_TOKEN';

@Injectable()
export class OidcProviderAdminClient {
  private readonly logger = new Logger(OidcProviderAdminClient.name);

  constructor(private readonly httpService: HttpService) {}

  /**
   * Headers for every provider admin API call.
   * `hostHeader` must match the provider's current ExternalDomain — the pod rejects
   * requests with a different Host. During bootstrap/domain-change the ExternalDomain
   * matches the pod's current config, so callers pass the domain in use at the
   * moment of the call (e.g. the OLD domain during a sync, or the bootstrap
   * nip.io domain right after cluster creation).
   */
  /** Stop (or restore) a person's sign-in, keeping the account. */
  async setUserActive(
    pat: string,
    hostHeader: string,
    userId: string,
    active: boolean,
  ): Promise<void> {
    await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/users/${userId}/${
          active ? '_reactivate' : '_deactivate'
        }`,
        {},
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  /** The organisation's sign-in settings, and the identity providers it shows. */
  async getLoginPolicy(pat: string, hostHeader: string): Promise<LoginPolicy> {
    const resp = await firstValueFrom(
      this.httpService.get(
        `${resolveProviderBaseUrl()}/management/v1/policies/login`,
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    const policy = resp.data?.policy ?? {};
    return {
      isDefault: policy.isDefault === true,
      allowRegister: policy.allowRegister === true,
      allowExternalIdp: policy.allowExternalIdp === true,
      idpIds: ((policy.idps as Array<{ idpId?: string }>) ?? [])
        .map((i) => i.idpId)
        .filter((id): id is string => !!id),
      settings: policySettings(policy),
      factors: {
        secondFactors: (policy.secondFactors as string[]) ?? [],
        multiFactors: (policy.multiFactors as string[]) ?? [],
      },
    };
  }

  /**
   * Let people register on their own and sign in with an external provider,
   * keeping username and password. Creates the organisation's own policy when
   * it still follows the instance default, updates it otherwise.
   */
  async openSelfRegistration(
    pat: string,
    hostHeader: string,
    current: Pick<LoginPolicy, 'isDefault' | 'settings' | 'factors'>,
  ): Promise<void> {
    await this.writeLoginPolicy(pat, hostHeader, current, {
      allowUsernamePassword: true,
      allowRegister: true,
      allowExternalIdp: true,
    });
  }

  /** Change some sign-in settings and keep every other one as it is. */
  async writeLoginPolicy(
    pat: string,
    hostHeader: string,
    current: Pick<LoginPolicy, 'isDefault' | 'settings' | 'factors'>,
    changes: Partial<
      Record<
        'allowUsernamePassword' | 'allowRegister' | 'allowExternalIdp',
        boolean
      >
    >,
  ): Promise<void> {
    // The provider replaces the whole policy: anything left out goes back to
    // zero, and a password check that lives 0s sends every sign-in back to
    // the password page. The factors go only with a new one, and without them
    // nobody is asked for the second step they set up.
    const body = {
      ...current.settings,
      ...(current.isDefault ? current.factors : {}),
      ...changes,
    };
    const url = `${resolveProviderBaseUrl()}/management/v1/policies/login`;
    const options = { headers: this.headers(pat, hostHeader) };
    await firstValueFrom(
      current.isDefault
        ? this.httpService.post(url, body, options)
        : this.httpService.put(url, body, options),
    );
  }

  /**
   * Puts back what may be asked after the password, where a policy of ours
   * lost it. Once: whoever empties the list later means it.
   */
  async restoreSecondFactors(
    pat: string,
    hostHeader: string,
  ): Promise<boolean> {
    const mark = (value: string) =>
      this.setOrgMetadata(pat, hostHeader, SECOND_FACTORS_MARK, value);
    const before = await this.findOrgMetadata(
      pat,
      hostHeader,
      SECOND_FACTORS_MARK,
    );
    if (before === 'kept') return false;
    const { isDefault, factors } = await this.getLoginPolicy(pat, hostHeader);
    if (isDefault) return false;
    if (before === null) {
      if (Object.values(factors).some((list) => list.length)) {
        await mark('kept');
        return false;
      }
      await mark('restoring');
    }
    for (const { path, type } of SECOND_FACTORS) {
      await firstValueFrom(
        this.httpService.post(
          `${resolveProviderBaseUrl()}/management/v1/policies/login/${path}`,
          { type },
          { headers: this.headers(pat, hostHeader) },
        ),
      ).catch((error) => {
        if (error?.response?.status !== 409) throw error;
      });
    }
    await mark('kept');
    return true;
  }

  /** The organisation's own identity providers, never the instance-wide ones. */
  async listIdentityProviders(
    pat: string,
    hostHeader: string,
  ): Promise<Array<{ id: string; name: string; type: string }>> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/idps/templates/_search`,
        {
          query: { limit: 100 },
          queries: [{ ownerTypeQuery: { ownerType: IDP_OWNER_TYPE_ORG } }],
        },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return ((resp.data?.result as Array<Record<string, string>>) ?? [])
      .filter((p) => !p.owner || p.owner === IDP_OWNER_TYPE_ORG)
      .map((p) => ({ id: p.id, name: p.name, type: p.type }));
  }

  /**
   * A GitHub or Google sign-in. Accounts are created on first sign-in and never
   * linked to an existing one by email: linking would let whoever controls an
   * external account with the same address take over the existing one.
   */
  async addSocialIdentityProvider(
    pat: string,
    hostHeader: string,
    kind: SocialIdentityProviderKind,
    params: SocialIdentityProviderParams,
  ): Promise<string> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/idps/${kind}`,
        socialProviderBody(kind, params),
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return resp.data.id as string;
  }

  /** New credentials for a sign-in that already exists, keeping its accounts. */
  async updateSocialIdentityProvider(
    pat: string,
    hostHeader: string,
    kind: SocialIdentityProviderKind,
    idpId: string,
    params: SocialIdentityProviderParams,
  ): Promise<void> {
    await firstValueFrom(
      this.httpService.put(
        `${resolveProviderBaseUrl()}/management/v1/idps/${kind}/${encodeURIComponent(idpId)}`,
        socialProviderBody(kind, params),
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  /** Take an identity provider off the organisation's sign-in page. */
  async removeIdentityProviderFromLogin(
    pat: string,
    hostHeader: string,
    idpId: string,
  ): Promise<void> {
    await firstValueFrom(
      this.httpService.delete(
        `${resolveProviderBaseUrl()}/management/v1/policies/login/idps/${encodeURIComponent(idpId)}`,
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  /** Delete an identity provider together with the credentials it holds. */
  async deleteIdentityProvider(
    pat: string,
    hostHeader: string,
    idpId: string,
  ): Promise<void> {
    await firstValueFrom(
      this.httpService.delete(
        `${resolveProviderBaseUrl()}/management/v1/idps/${encodeURIComponent(idpId)}`,
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  /** Show an identity provider on the organisation's sign-in page. */
  async addIdentityProviderToLogin(
    pat: string,
    hostHeader: string,
    idpId: string,
  ): Promise<void> {
    await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/policies/login/idps`,
        { idpId, ownerType: IDP_OWNER_TYPE_ORG },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  private headers(pat: string, hostHeader: string): Record<string, string> {
    return {
      Authorization: `Bearer ${pat}`,
      'Content-Type': 'application/json',
      Host: hostHeader,
    };
  }

  async verifyPat(pat: string, hostHeader: string): Promise<string | null> {
    try {
      const resp = await firstValueFrom(
        this.httpService.get(`${resolveProviderBaseUrl()}/auth/v1/users/me`, {
          headers: this.headers(pat, hostHeader),
        }),
      );
      return resp.data?.user?.userName ?? null;
    } catch (err) {
      this.logger.error(`PAT verification failed: ${err.message}`);
      return null;
    }
  }

  async findProjectByName(
    pat: string,
    hostHeader: string,
    name: string,
  ): Promise<OidcProject | null> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/projects/_search`,
        {
          queries: [
            { nameQuery: { name, method: 'TEXT_QUERY_METHOD_EQUALS' } },
          ],
        },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    const match = resp.data?.result?.[0];
    return match ? { id: match.id, name: match.name } : null;
  }

  async createProject(
    pat: string,
    hostHeader: string,
    name: string,
  ): Promise<OidcProject> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/projects`,
        { name, projectRoleAssertion: true },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return { id: resp.data.id, name };
  }

  /**
   * Every role key on the project, in one call.
   *
   * `findRole` already fetched the whole list and filtered it in memory, so
   * asking it once per role meant N searches to answer one question. The
   * reconcile loop needs the set, not a membership test at a time.
   *
   * Throws where `findRole` swallowed: a search that fails is "I do not know
   * which roles exist", and answering "none" to that would make the caller
   * create every role again on every boot.
   */
  async listRoleKeys(
    pat: string,
    hostHeader: string,
    projectId: string,
  ): Promise<Set<string>> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/projects/${projectId}/roles/_search`,
        {},
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return new Set<string>(
      ((resp.data?.result ?? []) as Array<{ key: string }>).map((r) => r.key),
    );
  }

  async findRole(
    pat: string,
    hostHeader: string,
    projectId: string,
    roleKey: string,
  ): Promise<OidcRole | null> {
    try {
      const keys = await this.listRoleKeys(pat, hostHeader, projectId);
      return keys.has(roleKey) ? { key: roleKey } : null;
    } catch {
      return null;
    }
  }

  async createRole(
    pat: string,
    hostHeader: string,
    projectId: string,
    roleKey: string,
    displayName: string,
  ): Promise<void> {
    try {
      await firstValueFrom(
        this.httpService.post(
          `${resolveProviderBaseUrl()}/management/v1/projects/${projectId}/roles`,
          { roleKey, displayName },
          { headers: this.headers(pat, hostHeader) },
        ),
      );
    } catch (err) {
      // Zitadel returns 409-like error with code 6 when role already exists.
      const data = err.response?.data;
      if (data?.code === 6 || data?.message?.includes('already exists')) {
        return;
      }
      throw err;
    }
  }

  async findOidcAppByName(
    pat: string,
    hostHeader: string,
    projectId: string,
    name: string,
  ): Promise<OidcApp | null> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/projects/${projectId}/apps/_search`,
        {
          queries: [
            { nameQuery: { name, method: 'TEXT_QUERY_METHOD_EQUALS' } },
          ],
        },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    const match = resp.data?.result?.[0];
    if (!match?.oidcConfig?.clientId) return null;
    return {
      appId: match.id,
      projectId,
      clientId: match.oidcConfig.clientId,
      redirectUris: match.oidcConfig.redirectUris ?? [],
      postLogoutRedirectUris: match.oidcConfig.postLogoutRedirectUris ?? [],
    };
  }

  async deleteOidcApp(
    pat: string,
    hostHeader: string,
    projectId: string,
    appId: string,
  ): Promise<void> {
    await firstValueFrom(
      this.httpService.delete(
        `${resolveProviderBaseUrl()}/management/v1/projects/${projectId}/apps/${appId}`,
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  async createOidcApp(
    pat: string,
    hostHeader: string,
    projectId: string,
    params: {
      name: string;
      redirectUris: string[];
      postLogoutRedirectUris: string[];
    },
  ): Promise<OidcApp> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/projects/${projectId}/apps/oidc`,
        {
          name: params.name,
          redirectUris: params.redirectUris,
          postLogoutRedirectUris: params.postLogoutRedirectUris,
          responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
          grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE', REFRESH_GRANT],
          appType: 'OIDC_APP_TYPE_USER_AGENT',
          authMethodType: 'OIDC_AUTH_METHOD_TYPE_NONE',
          accessTokenType: 'OIDC_TOKEN_TYPE_JWT',
          accessTokenRoleAssertion: true,
          idTokenRoleAssertion: true,
          idTokenUserinfoAssertion: true,
          devMode: true,
        },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return {
      appId: resp.data.appId,
      projectId,
      clientId: resp.data.clientId,
      redirectUris: params.redirectUris,
      postLogoutRedirectUris: params.postLogoutRedirectUris,
    };
  }

  async createWebOidcApp(
    pat: string,
    hostHeader: string,
    projectId: string,
    params: {
      name: string;
      redirectUris: string[];
      postLogoutRedirectUris?: string[];
    },
  ): Promise<OidcApp> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/projects/${projectId}/apps/oidc`,
        {
          name: params.name,
          redirectUris: params.redirectUris,
          postLogoutRedirectUris: params.postLogoutRedirectUris ?? [],
          responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
          grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE'],
          appType: 'OIDC_APP_TYPE_WEB',
          authMethodType: 'OIDC_AUTH_METHOD_TYPE_BASIC',
          accessTokenType: 'OIDC_TOKEN_TYPE_JWT',
        },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return {
      appId: resp.data.appId,
      projectId,
      clientId: resp.data.clientId,
      clientSecret: resp.data.clientSecret,
      redirectUris: params.redirectUris,
      postLogoutRedirectUris: params.postLogoutRedirectUris ?? [],
    };
  }

  async createNativeOidcApp(
    pat: string,
    hostHeader: string,
    projectId: string,
    name: string,
    redirectUris: string[],
  ): Promise<OidcApp> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/projects/${projectId}/apps/oidc`,
        {
          name,
          redirectUris,
          postLogoutRedirectUris: [],
          responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
          grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE'],
          appType: 'OIDC_APP_TYPE_NATIVE',
          authMethodType: 'OIDC_AUTH_METHOD_TYPE_NONE',
          accessTokenType: 'OIDC_TOKEN_TYPE_JWT',
          accessTokenRoleAssertion: true,
          idTokenRoleAssertion: true,
          idTokenUserinfoAssertion: true,
          devMode: true,
        },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return {
      appId: resp.data.appId,
      projectId,
      clientId: resp.data.clientId,
      redirectUris,
      postLogoutRedirectUris: [],
    };
  }

  /**
   * Replaces the OIDC config of an existing app. Zitadel's PUT replaces the
   * whole oidcConfig block, so we fetch the current one and echo back the
   * non-URI fields unchanged.
   */
  async updateOidcAppUris(
    pat: string,
    hostHeader: string,
    app: OidcApp,
    updates: { redirectUris: string[]; postLogoutRedirectUris: string[] },
  ): Promise<void> {
    const existing = await firstValueFrom(
      this.httpService.get(
        `${resolveProviderBaseUrl()}/management/v1/projects/${app.projectId}/apps/${app.appId}`,
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    const oidc = existing.data?.app?.oidcConfig ?? {};

    await firstValueFrom(
      this.httpService.put(
        `${resolveProviderBaseUrl()}/management/v1/projects/${app.projectId}/apps/${app.appId}/oidc_config`,
        {
          redirectUris: updates.redirectUris,
          postLogoutRedirectUris: updates.postLogoutRedirectUris,
          responseTypes: oidc.responseTypes,
          grantTypes: oidc.grantTypes,
          appType: oidc.appType,
          authMethodType: oidc.authMethodType,
          accessTokenType: oidc.accessTokenType,
          accessTokenRoleAssertion: oidc.accessTokenRoleAssertion,
          idTokenRoleAssertion: oidc.idTokenRoleAssertion,
          idTokenUserinfoAssertion: oidc.idTokenUserinfoAssertion,
          devMode: oidc.devMode,
        },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  /**
   * Lets the app renew a sign-in without the person, which the dashboard's
   * session does on the server. True when the app had to be changed.
   */
  async ensureRefreshGrant(
    pat: string,
    hostHeader: string,
    projectId: string,
    appId: string,
  ): Promise<boolean> {
    const at = `${resolveProviderBaseUrl()}/management/v1/projects/${projectId}/apps/${appId}`;
    const options = { headers: this.headers(pat, hostHeader) };
    const existing = await firstValueFrom(this.httpService.get(at, options));
    const oidc = existing.data?.app?.oidcConfig ?? {};
    const grants: string[] = oidc.grantTypes ?? [];
    if (grants.includes(REFRESH_GRANT)) return false;
    await firstValueFrom(
      this.httpService.put(
        `${at}/oidc_config`,
        {
          redirectUris: oidc.redirectUris,
          postLogoutRedirectUris: oidc.postLogoutRedirectUris,
          responseTypes: oidc.responseTypes,
          grantTypes: [
            ...(grants.length
              ? grants
              : ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE']),
            REFRESH_GRANT,
          ],
          appType: oidc.appType,
          authMethodType: oidc.authMethodType,
          accessTokenType: oidc.accessTokenType,
          accessTokenRoleAssertion: oidc.accessTokenRoleAssertion,
          idTokenRoleAssertion: oidc.idTokenRoleAssertion,
          idTokenUserinfoAssertion: oidc.idTokenUserinfoAssertion,
          devMode: oidc.devMode,
        },
        options,
      ),
    );
    return true;
  }

  /**
   * Idempotently ensures the OIDC app has role-assertion flags enabled so
   * access/id tokens carry the `urn:zitadel:iam:org:project:roles` claim.
   * Returns true if a PUT was performed, false if the config was already ok.
   */
  async ensureRoleAssertionFlags(
    pat: string,
    hostHeader: string,
    projectId: string,
    appId: string,
  ): Promise<boolean> {
    const existing = await firstValueFrom(
      this.httpService.get(
        `${resolveProviderBaseUrl()}/management/v1/projects/${projectId}/apps/${appId}`,
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    const oidc = existing.data?.app?.oidcConfig ?? {};

    const alreadyEnabled =
      oidc.accessTokenRoleAssertion === true &&
      oidc.idTokenRoleAssertion === true &&
      oidc.idTokenUserinfoAssertion === true;
    if (alreadyEnabled) return false;

    await firstValueFrom(
      this.httpService.put(
        `${resolveProviderBaseUrl()}/management/v1/projects/${projectId}/apps/${appId}/oidc_config`,
        {
          redirectUris: oidc.redirectUris,
          postLogoutRedirectUris: oidc.postLogoutRedirectUris,
          responseTypes: oidc.responseTypes,
          grantTypes: oidc.grantTypes,
          appType: oidc.appType,
          authMethodType: oidc.authMethodType,
          accessTokenType: oidc.accessTokenType,
          accessTokenRoleAssertion: true,
          idTokenRoleAssertion: true,
          idTokenUserinfoAssertion: true,
          devMode: oidc.devMode,
        },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return true;
  }

  async findUserByUsername(
    pat: string,
    hostHeader: string,
    usernamePrefix: string,
  ): Promise<OidcUser | null> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/users/_search`,
        {
          queries: [
            {
              userNameQuery: {
                userName: usernamePrefix,
                method: 'TEXT_QUERY_METHOD_STARTS_WITH',
              },
            },
          ],
        },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    const match = resp.data?.result?.[0];
    return match ? { id: match.id, userName: match.userName } : null;
  }

  async findUserByEmail(
    pat: string,
    hostHeader: string,
    email: string,
  ): Promise<OidcUser | null> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/users/_search`,
        {
          queries: [
            {
              emailQuery: {
                emailAddress: email,
                method: 'TEXT_QUERY_METHOD_EQUALS',
              },
            },
          ],
        },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    const match = resp.data?.result?.[0];
    return match ? { id: match.id, userName: match.userName } : null;
  }

  async createHumanUser(
    pat: string,
    hostHeader: string,
    params: CreateHumanUserParams,
  ): Promise<OidcUser> {
    const body: Record<string, unknown> = {
      userName: params.userName,
      profile: {
        firstName: params.firstName,
        lastName: params.lastName,
        displayName: `${params.firstName} ${params.lastName}`.trim(),
      },
      email: {
        email: params.email,
        isEmailVerified: params.isEmailVerified ?? true,
      },
    };
    if (params.initialPassword) {
      body.password = params.initialPassword;
      body.passwordChangeRequired = params.passwordChangeRequired ?? true;
    }
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/users/human/_import`,
        body,
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return {
      id: resp.data.userId,
      userName: params.userName,
      email: params.email,
      firstName: params.firstName,
      lastName: params.lastName,
    };
  }

  async listUsers(
    pat: string,
    hostHeader: string,
    query?: { limit?: number; offset?: number; emailContains?: string },
  ): Promise<OidcUser[]> {
    const queries: Array<Record<string, unknown>> = [];
    if (query?.emailContains) {
      queries.push({
        emailQuery: {
          emailAddress: query.emailContains,
          method: 'TEXT_QUERY_METHOD_CONTAINS',
        },
      });
    }
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/users/_search`,
        {
          query: {
            offset: String(query?.offset ?? 0),
            limit: query?.limit ?? 100,
            asc: true,
          },
          queries,
        },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return ((resp.data?.result as any[]) ?? []).map(this.mapUser);
  }

  async getUser(
    pat: string,
    hostHeader: string,
    userId: string,
  ): Promise<OidcUser | null> {
    try {
      const resp = await firstValueFrom(
        this.httpService.get(
          `${resolveProviderBaseUrl()}/management/v1/users/${userId}`,
          { headers: this.headers(pat, hostHeader) },
        ),
      );
      return resp.data?.user ? this.mapUser(resp.data.user) : null;
    } catch (err) {
      const status = (err as { response?: { status?: number } }).response
        ?.status;
      if (status === 404) return null;
      throw err;
    }
  }

  /**
   * Whether a person must still change the password they were given, read from
   * the user API v2 (`human.passwordChangeRequired`); v1 does not carry it.
   * Null when the user is not found or is not a person.
   */
  async passwordChangeRequired(
    pat: string,
    hostHeader: string,
    userId: string,
  ): Promise<{ changeRequired: boolean; changedAt: string | null } | null> {
    try {
      const resp = await firstValueFrom(
        this.httpService.get(
          `${resolveProviderBaseUrl()}/v2/users/${encodeURIComponent(userId)}`,
          { headers: this.headers(pat, hostHeader) },
        ),
      );
      const human = resp.data?.user?.human;
      if (!human) return null;
      return {
        changeRequired: human.passwordChangeRequired === true,
        changedAt: human.passwordChanged ?? null,
      };
    } catch (err) {
      const status = (err as { response?: { status?: number } }).response
        ?.status;
      if (status === 404) return null;
      throw err;
    }
  }

  /**
   * A machine (service) user — the identity an agent gets instead of borrowing
   * a person's.
   *
   * `accessTokenType` is pinned to JWT and is not a parameter, because with the
   * provider's default — an opaque bearer token — the reserved claim
   * `urn:zitadel:iam:org:project:roles` is **not asserted on the access token
   * at all**. Every `mcp:*` role granted to this identity would then be
   * invisible to `mcpScopesOf`, and the agent would arrive carrying no ceiling
   * rather than the narrow one it was given: a silent widening, which is the
   * one failure mode a ceiling must not have. Making it an option would make
   * that failure reachable by getting one argument wrong.
   */
  async createMachineUser(
    pat: string,
    hostHeader: string,
    params: { userName: string; name: string; description?: string },
  ): Promise<OidcMachineUser> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/users/machine`,
        {
          userName: params.userName,
          name: params.name,
          description: params.description,
          accessTokenType: 'ACCESS_TOKEN_TYPE_JWT',
        },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return {
      id: resp.data.userId,
      userName: params.userName,
      name: params.name,
    };
  }

  /**
   * Mints the client-credentials secret for a machine user.
   *
   * PUT, not POST, and it replaces whatever was there: calling it twice is how
   * a leaked agent credential is rotated. The secret comes back once and the
   * provider never shows it again.
   */
  async generateMachineSecret(
    pat: string,
    hostHeader: string,
    userId: string,
  ): Promise<OidcMachineSecret> {
    const resp = await firstValueFrom(
      this.httpService.put(
        `${resolveProviderBaseUrl()}/management/v1/users/${userId}/secret`,
        {},
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return {
      clientId: resp.data.clientId,
      clientSecret: resp.data.clientSecret,
    };
  }

  /**
   * The machine users on the org, and only those.
   *
   * The type filter is asserted on the way out rather than trusted: the
   * provider's gateway discards query fields it does not recognise, so a
   * misspelled filter comes back as an unfiltered list of *every* user — human
   * accounts included — with no error to notice. A list of people is not a
   * harmless wrong answer to "which agents exist".
   */
  async listMachineUsers(
    pat: string,
    hostHeader: string,
  ): Promise<OidcMachineUser[]> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/users/_search`,
        { queries: [{ typeQuery: { type: 'TYPE_MACHINE' } }] },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    const rows = (resp.data?.result ?? []) as Array<{
      id: string;
      userName: string;
      machine?: { name?: string };
      human?: unknown;
    }>;
    return rows
      .filter((r) => !!r.machine && !r.human)
      .map((r) => ({ id: r.id, userName: r.userName, name: r.machine?.name }));
  }

  async deleteUser(
    pat: string,
    hostHeader: string,
    userId: string,
  ): Promise<void> {
    await firstValueFrom(
      this.httpService.delete(
        `${resolveProviderBaseUrl()}/management/v1/users/${userId}`,
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  async resendUserInitialization(
    pat: string,
    hostHeader: string,
    userId: string,
    email: string,
  ): Promise<void> {
    await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/users/${userId}/_resend_initialization`,
        { email },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  /**
   * Create an invite code for a user via the user_service v2 API and have the
   * provider RETURN it (returnCode) instead of emailing it — so Flui can surface
   * a copyable invite link without any SMTP configured. `details.resourceOwner`
   * is the user's organization id, needed to build the verification link.
   */
  async createInviteCode(
    pat: string,
    hostHeader: string,
    userId: string,
  ): Promise<{ code: string; orgId?: string }> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/v2/users/${userId}/invite_code`,
        { returnCode: {} },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return {
      code: resp.data?.inviteCode,
      orgId: resp.data?.details?.resourceOwner,
    };
  }

  /**
   * Force the user's email to verified. The `_import` isEmailVerified flag does
   * not stick, and v1 UpdateHumanEmail rejects an unchanged address
   * (FailedPrecondition), so we use the v2 SetEmail `isVerified` variant which
   * marks the address verified directly — otherwise the legacy invite/init flow
   * stalls on an email-verification code we cannot deliver without SMTP.
   */
  async setEmailVerified(
    pat: string,
    hostHeader: string,
    userId: string,
    email: string,
  ): Promise<void> {
    await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/v2/users/${userId}/email`,
        { email, isVerified: true },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  async setUserPassword(
    pat: string,
    hostHeader: string,
    userId: string,
    password: string,
    changeRequired = true,
  ): Promise<void> {
    await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/users/${userId}/password`,
        { password, noChangeRequired: !changeRequired },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  async listUserGrants(
    pat: string,
    hostHeader: string,
    userId: string,
  ): Promise<OidcUserGrant[]> {
    const resp = await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/users/grants/_search`,
        {
          queries: [{ userIdQuery: { userId } }],
        },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
    return ((resp.data?.result as any[]) ?? []).map((g) => ({
      grantId: g.id,
      projectId: g.projectId,
      roleKeys: g.roleKeys ?? [],
    }));
  }

  async revokeUserGrant(
    pat: string,
    hostHeader: string,
    userId: string,
    grantId: string,
  ): Promise<void> {
    await firstValueFrom(
      this.httpService.delete(
        `${resolveProviderBaseUrl()}/management/v1/users/${userId}/grants/${grantId}`,
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  async getLabelPolicy(
    pat: string,
    hostHeader: string,
  ): Promise<OidcLabelPolicy | null> {
    try {
      const resp = await firstValueFrom(
        this.httpService.get(
          `${resolveProviderBaseUrl()}/management/v1/policies/label`,
          { headers: this.headers(pat, hostHeader) },
        ),
      );
      const p = resp.data?.policy;
      if (!p) return null;
      return {
        isDefault: !!p.isDefault,
        primaryColor: p.primaryColor,
        primaryColorDark: p.primaryColorDark,
        backgroundColor: p.backgroundColor,
        backgroundColorDark: p.backgroundColorDark,
        warnColor: p.warnColor,
        warnColorDark: p.warnColorDark,
        fontColor: p.fontColor,
        fontColorDark: p.fontColorDark,
        logoUrl: p.logoUrl,
        logoUrlDark: p.logoUrlDark,
        iconUrl: p.iconUrl,
        iconUrlDark: p.iconUrlDark,
        hideLoginNameSuffix: p.hideLoginNameSuffix,
        disableWatermark: p.disableWatermark,
      };
    } catch {
      return null;
    }
  }

  async upsertCustomLabelPolicy(
    pat: string,
    hostHeader: string,
    policy: Omit<OidcLabelPolicy, 'isDefault'>,
  ): Promise<void> {
    const current = await this.getLabelPolicy(pat, hostHeader);
    const body = {
      primaryColor: policy.primaryColor,
      primaryColorDark: policy.primaryColorDark,
      backgroundColor: policy.backgroundColor,
      backgroundColorDark: policy.backgroundColorDark,
      warnColor: policy.warnColor,
      warnColorDark: policy.warnColorDark,
      fontColor: policy.fontColor,
      fontColorDark: policy.fontColorDark,
      hideLoginNameSuffix: policy.hideLoginNameSuffix ?? false,
      disableWatermark: policy.disableWatermark ?? true,
    };
    const headers = this.headers(pat, hostHeader);
    const url = `${resolveProviderBaseUrl()}/management/v1/policies/label`;
    try {
      if (!current || current.isDefault) {
        await firstValueFrom(this.httpService.post(url, body, { headers }));
      } else {
        await firstValueFrom(this.httpService.put(url, body, { headers }));
      }
    } catch (err) {
      if (!isUnchangedPolicyError(err)) throw err;
    }
  }

  async activateLabelPolicy(pat: string, hostHeader: string): Promise<void> {
    await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/policies/label/_activate`,
        {},
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  /**
   * Uploads a branding asset (logo/icon, light/dark) to the provider.
   * Provider stores it under the org's label policy and serves it from
   * the asset URL returned via getLabelPolicy after activation.
   */
  async uploadBrandingAsset(
    pat: string,
    hostHeader: string,
    kind: BrandingAssetKind,
    fileBytes: Buffer,
    fileName: string,
    contentType: string,
  ): Promise<void> {
    const form = new FormData();
    const blob = new Blob([new Uint8Array(fileBytes)], { type: contentType });
    form.append('file', blob, fileName);
    await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}${BRANDING_ASSET_PATHS[kind]}`,
        form,
        {
          headers: {
            Authorization: `Bearer ${pat}`,
            Host: hostHeader,
            // Content-Type is set automatically by axios when body is FormData.
          },
        },
      ),
    );
  }

  async getOrgMetadata(
    pat: string,
    hostHeader: string,
    key: string,
  ): Promise<string | null> {
    try {
      const resp = await firstValueFrom(
        this.httpService.get(
          `${resolveProviderBaseUrl()}/management/v1/metadata/${encodeURIComponent(key)}`,
          { headers: this.headers(pat, hostHeader) },
        ),
      );
      const value = resp.data?.metadata?.value;
      if (!value) return null;
      try {
        return Buffer.from(String(value), 'base64').toString('utf8');
      } catch {
        return String(value);
      }
    } catch (err) {
      const status = (err as { response?: { status?: number } }).response
        ?.status;
      if (status === 404 || status === 5) return null;
      return null;
    }
  }

  /** Like {@link getOrgMetadata}, but only an absent key reads as `null`: an unreachable provider throws. */
  async findOrgMetadata(
    pat: string,
    hostHeader: string,
    key: string,
  ): Promise<string | null> {
    try {
      const resp = await firstValueFrom(
        this.httpService.get(
          `${resolveProviderBaseUrl()}/management/v1/metadata/${encodeURIComponent(key)}`,
          { headers: this.headers(pat, hostHeader) },
        ),
      );
      const value = resp.data?.metadata?.value;
      return value
        ? Buffer.from(String(value), 'base64').toString('utf8')
        : null;
    } catch (err) {
      if (
        (err as { response?: { status?: number } }).response?.status === 404
      ) {
        return null;
      }
      throw err;
    }
  }

  async setOrgMetadata(
    pat: string,
    hostHeader: string,
    key: string,
    value: string,
  ): Promise<void> {
    await firstValueFrom(
      this.httpService.post(
        `${resolveProviderBaseUrl()}/management/v1/metadata/${encodeURIComponent(key)}`,
        { value: Buffer.from(value, 'utf8').toString('base64') },
        { headers: this.headers(pat, hostHeader) },
      ),
    );
  }

  private readonly mapUser = (raw: any): OidcUser => ({
    id: raw.id,
    userName: raw.userName,
    email: raw.human?.email?.email,
    emailVerified: raw.human?.email?.isEmailVerified === true,
    firstName: raw.human?.profile?.firstName,
    lastName: raw.human?.profile?.lastName,
    state: raw.state,
    isMachine: !!raw.machine,
  });

  async grantUserRole(
    pat: string,
    hostHeader: string,
    userId: string,
    projectId: string,
    roleKeys: string[],
  ): Promise<void> {
    try {
      await firstValueFrom(
        this.httpService.post(
          `${resolveProviderBaseUrl()}/management/v1/users/${userId}/grants`,
          { projectId, roleKeys },
          { headers: this.headers(pat, hostHeader) },
        ),
      );
    } catch (err) {
      // Ignore "grant already exists" — Zitadel returns an error for duplicates.
      const data = err.response?.data;
      if (data?.code === 6 || data?.message?.includes('already exists')) {
        return;
      }
      throw err;
    }
  }

  async isReady(hostHeader: string): Promise<boolean> {
    try {
      const resp = await firstValueFrom(
        this.httpService.get(`${resolveProviderBaseUrl()}/debug/ready`, {
          headers: { Host: hostHeader },
          validateStatus: () => true,
        }),
      );
      return resp.status === 200;
    } catch {
      return false;
    }
  }
}
