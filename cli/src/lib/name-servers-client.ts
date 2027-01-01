import type { NameServersChoice } from 'src/modules/infrastructure/clusters/utils/name-servers.core';
import type { NameServersView } from 'src/modules/name-servers/name-servers-view.core';
import { ApiClient } from './api-client';
import { ConfigStorage } from './config-storage';

export class NameServersClient {
  constructor(readonly api: ApiClient) {}

  static fromConfig(): NameServersClient {
    const config = new ConfigStorage();
    return new NameServersClient(
      new ApiClient({
        baseUrl: config.getApiUrlOrThrow(),
        apiKey: config.getApiKeyOrThrow(),
      }),
    );
  }

  view(clusterId: string): Promise<NameServersView> {
    return this.api.get<NameServersView>(path(clusterId));
  }

  change(
    clusterId: string,
    choice: NameServersChoice,
  ): Promise<NameServersView> {
    return this.api.put<NameServersView>(path(clusterId), choice);
  }
}

const path = (clusterId: string): string =>
  `/infrastructure/clusters/${encodeURIComponent(clusterId)}/name-servers`;
