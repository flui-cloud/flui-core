import { ApiClient } from './api-client';
import { ConfigStorage } from './config-storage';
import { DependencyChoiceInput } from './install-options';
import type { ResourceOverridesInput } from './resource-overrides';
import type { UdpPortsView } from './udp-ports';

export interface CatalogApp {
  id: string;
  slug: string;
  name: string;
  version: string;
  category: string;
  appKind: string;
  appType: string;
  tags: string[];
  description?: string;
  license?: string;
}

export interface CatalogInputPrompt {
  name: string;
  label?: string;
  default?: string;
  sensitive?: boolean;
  description?: string;
  pattern?: string;
  patternDescription?: string;
  minLength?: number;
  maxLength?: number;
}

export interface CatalogInstall {
  id: string;
  slug: string;
  displayName: string;
  clusterId: string;
  status: string;
  applicationIds: string[];
  requestedDomain?: string;
  resolvedFqdn?: string;
  errorMessage?: string;
  canResume?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface InstallCatalogAppInput {
  clusterId: string;
  projectId?: string;
  displayName: string;
  domain?: string;
  exposure?: string;
  skipEndpoint?: boolean;
  allowMasterPlacement?: boolean;
  force?: boolean;
  userInputs?: Record<string, string>;
  envOverrides?: Record<string, string>;
  options?: Record<string, boolean>;
  authMode?: 'native' | 'oidc' | 'proxy' | 'none';
  identityInstallId?: string;
  dependencyChoices?: DependencyChoiceInput[];
  resourceOverrides?: ResourceOverridesInput;
}

/**
 * Installing from the catalog existed on the API and on a screen, and nowhere a
 * script could reach — so putting an application on a cluster was a click, and
 * rebuilding an instance was a person repeating clicks in order.
 */
export class CatalogClient {
  private readonly api: ApiClient;

  constructor(api: ApiClient) {
    this.api = api;
  }

  static fromConfig(): CatalogClient {
    const cfg = new ConfigStorage();
    const apiUrl = cfg.getApiUrlOrThrow();
    const apiKey = cfg.getApiKeyOrThrow();
    return new CatalogClient(new ApiClient({ baseUrl: apiUrl, apiKey }));
  }

  async list(query?: {
    search?: string;
    category?: string;
  }): Promise<CatalogApp[]> {
    const params = new URLSearchParams();
    if (query?.search) params.set('search', query.search);
    if (query?.category) params.set('category', query.category);
    const qs = params.toString();
    const suffix = qs ? `?${qs}` : '';
    return this.api.get<CatalogApp[]>(`/catalog${suffix}`);
  }

  /** The building blocks, which `/catalog` hides because they are dependencies. */
  async listBuildingBlocks(): Promise<CatalogApp[]> {
    return this.api.get<CatalogApp[]>('/catalog/building-blocks');
  }

  async install(
    slug: string,
    input: InstallCatalogAppInput,
  ): Promise<CatalogInstall> {
    return this.api.post<CatalogInstall>(
      `/catalog/${encodeURIComponent(slug)}/install`,
      input,
    );
  }

  async getPrompts(slug: string): Promise<CatalogInputPrompt[]> {
    const detail = await this.api.get<{
      userInputPrompts?: CatalogInputPrompt[];
    }>(`/catalog/${encodeURIComponent(slug)}`);
    return detail.userInputPrompts ?? [];
  }

  /** False for a stack, whose parts always install at the sizes it declares. */
  async resourceOverridesSupported(slug: string): Promise<boolean> {
    const detail = await this.api.get<{
      resourceOverridesSupported?: boolean;
    }>(`/catalog/${encodeURIComponent(slug)}`);
    return detail.resourceOverridesSupported !== false;
  }

  async udpPorts(slug: string, clusterId: string): Promise<UdpPortsView> {
    return this.api.post<UdpPortsView>(
      `/catalog/${encodeURIComponent(slug)}/udp-ports`,
      { clusterId },
    );
  }

  async getInstall(id: string): Promise<CatalogInstall> {
    return this.api.get<CatalogInstall>(
      `/catalog/installs/${encodeURIComponent(id)}`,
    );
  }
}
