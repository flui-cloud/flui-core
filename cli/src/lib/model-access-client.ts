import { ApiClient } from './api-client';
import { ConfigStorage } from './config-storage';

export interface ModelSource {
  kind: 'provider' | 'application';
  label: string;
  country: string | null;
  applicationId: string | null;
  models: string[];
  problem: string | null;
}

export interface ModelAccess {
  applicationId: string;
  applicationName: string | null;
  models: string[];
  tokensPerMonth: number | null;
  requestsPerMinute: number | null;
  variables: { address: string; key: string; model?: string };
  /** Where a person writes the address and the key, when the application reads no variable for them. */
  setIn?: string | null;
  state: 'waiting' | 'ready' | 'failed';
  reason: string | null;
  usedThisMonth?: number | null;
  monthEndsAt?: string | null;
}

export interface ClusterModels {
  gateway: 'none' | 'starting' | 'running' | 'failed';
  sources: ModelSource[];
  withheld: string[];
  applications: ModelAccess[];
}

export interface ModelUse {
  model: string;
  requests: number;
  failed: number;
  promptTokens: number;
  completionTokens: number;
}

export interface ModelConnection {
  id: string;
  label: string;
  prefix: string | null;
  country: string | null;
  models: string[];
  ownerUserId: string | null;
}

export interface AccessAsked {
  models: string[];
  tokensPerMonth?: number | null;
  requestsPerMinute?: number | null;
  variables?: { address?: string; key?: string; model?: string };
  allowOnControlServer?: boolean;
}

export class ModelAccessClient {
  constructor(private readonly api: ApiClient) {}

  static fromConfig(): ModelAccessClient {
    const cfg = new ConfigStorage();
    return new ModelAccessClient(
      new ApiClient({
        baseUrl: cfg.getApiUrlOrThrow(),
        apiKey: cfg.getApiKeyOrThrow(),
      }),
    );
  }

  onCluster(clusterId: string): Promise<ClusterModels> {
    return this.api.get(`/model-access/clusters/${clusterId}`);
  }

  removeGateway(clusterId: string): Promise<void> {
    return this.api.delete(`/model-access/clusters/${clusterId}/gateway`);
  }

  of(appId: string): Promise<ModelAccess> {
    return this.api.get(`/applications/${appId}/model-access`);
  }

  give(appId: string, asked: AccessAsked): Promise<ModelAccess> {
    return this.api.put(`/applications/${appId}/model-access`, asked);
  }

  newKey(
    appId: string,
    show: boolean,
  ): Promise<ModelAccess & { address?: string; key?: string }> {
    return this.api.post(
      `/applications/${appId}/model-access/key?show=${show}`,
      {},
    );
  }

  take(appId: string): Promise<void> {
    return this.api.delete(`/applications/${appId}/model-access`);
  }

  used(appId: string, days: number): Promise<ModelUse[]> {
    return this.api.get(
      `/applications/${appId}/model-access/usage?days=${days}`,
    );
  }

  connections(): Promise<ModelConnection[]> {
    return this.api.get('/inference/connections');
  }

  connect(asked: {
    label: string;
    baseUrl: string;
    apiKey: string;
    country?: string;
    models?: string[];
  }): Promise<ModelConnection> {
    return this.api.post('/inference/connections', asked);
  }

  changeConnection(
    id: string,
    change: { apiKey?: string; label?: string; country?: string },
  ): Promise<ModelConnection> {
    return this.api.patch(`/inference/connections/${id}`, change);
  }
}
