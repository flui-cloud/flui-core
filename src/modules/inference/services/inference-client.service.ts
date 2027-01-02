import { Injectable } from '@nestjs/common';
import { guardedRequest } from '../../../common/net/egress-guard';
import { filterAssistantModels } from '../utils/model-filter.util';

interface OpenAiModelsResponse {
  /** Some providers say how much a model reads: one that reads nothing makes sound or images. */
  data?: Array<{ id: string; context_length?: number }>;
}

@Injectable()
export class InferenceClientService {
  async listModelIds(baseUrl: string, apiKey: string): Promise<string[]> {
    const url = `${baseUrl.replace(/\/$/, '')}/models`;
    // Guarded: `baseUrl` is a field any authenticated account can set, and this
    // call is made from inside the cluster.
    const response = await guardedRequest<OpenAiModelsResponse>({
      method: 'GET',
      url,
      headers: { Authorization: `Bearer ${apiKey}` },
      timeout: 10000,
    });
    const ids = (response.data?.data ?? [])
      .filter(({ context_length }) => context_length !== 0)
      .map((m) => m.id);
    return filterAssistantModels(ids);
  }
}
