import { Injectable } from '@nestjs/common';
import { guardedRequest } from '../../../common/net/egress-guard';
import { filterAssistantModels } from '../utils/model-filter.util';

interface OpenAiModelsResponse {
  /** Some providers say how much a model reads: one that reads nothing makes sound or images. */
  data?: Array<{ id: string; context_length?: number }>;
}

@Injectable()
export class InferenceClientService {
  /** The ones that can hold a conversation. */
  async listModelIds(baseUrl: string, apiKey: string): Promise<string[]> {
    const models = await this.listModels(baseUrl, apiKey);
    return filterAssistantModels(
      models
        .filter(({ context_length }) => context_length !== 0)
        .map((m) => m.id),
    );
  }

  async listAllModelIds(baseUrl: string, apiKey: string): Promise<string[]> {
    return (await this.listModels(baseUrl, apiKey)).map((m) => m.id);
  }

  private async listModels(baseUrl: string, apiKey: string) {
    const url = `${baseUrl.replace(/\/$/, '')}/models`;
    // Guarded: `baseUrl` is a field any authenticated account can set, and this
    // call is made from inside the cluster.
    const response = await guardedRequest<OpenAiModelsResponse>({
      method: 'GET',
      url,
      headers: { Authorization: `Bearer ${apiKey}` },
      timeout: 10000,
    });
    return response.data?.data ?? [];
  }
}
