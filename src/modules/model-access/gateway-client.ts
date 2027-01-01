import axios, { AxiosInstance } from 'axios';
import {
  GatewayChanges,
  GatewayKey,
  GatewayModel,
  GatewayPresent,
  KEY_ROUTES,
  tokensOf,
} from './model-access.core';

const PAGE = 100;
/** A page waits for the count, and is of use without it. */
const COUNT_TIMEOUT_MS = 5_000;

export interface ModelUse {
  model: string;
  requests: number;
  failed: number;
  promptTokens: number;
  completionTokens: number;
}

export interface ModelMonth {
  tokens: number;
  until: string | null;
}

interface Metrics {
  api_requests?: number;
  failed_requests?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
}

interface Activity {
  results?: {
    breakdown?: {
      model_groups?: Record<string, { metrics?: Metrics }>;
    };
  }[];
  metadata?: { total_pages?: number };
}

/** The gateway clears a count some minutes after its month is over. */
const isOver = (resetAt?: string | null): boolean =>
  !!resetAt && Date.parse(resetAt) <= Date.now();

/** The administration of a LiteLLM, as far as Flui uses it. */
export class GatewayClient {
  private readonly http: AxiosInstance;

  constructor(baseURL: string, masterKey: string) {
    this.http = axios.create({
      baseURL,
      timeout: 30_000,
      maxRedirects: 0,
      headers: { Authorization: `Bearer ${masterKey}` },
    });
  }

  /** What each owner used since its count last started again, and when it starts next. */
  async months(): Promise<Map<string, ModelMonth>> {
    const keys = await this.every<{
      user_id?: string | null;
      spend?: number | null;
      budget_reset_at?: string | null;
    }>('/key/list', 'keys', { return_full_object: true }, COUNT_TIMEOUT_MS);
    const months = new Map<string, ModelMonth>();
    for (const { user_id: owner, spend, budget_reset_at: resetAt } of keys) {
      if (!owner) continue;
      const tokens = isOver(resetAt) ? 0 : tokensOf(spend ?? 0);
      // Two at once while a key is being replaced: the new one starts from the old.
      if (tokens < (months.get(owner)?.tokens ?? 0)) continue;
      months.set(owner, {
        tokens,
        until: isOver(resetAt) ? null : (resetAt ?? null),
      });
    }
    return months;
  }

  async present(): Promise<GatewayPresent> {
    // Not `/model/info`, which answers with an error while there is no model at all.
    const models = await this.every<{ model_info?: { id?: string } }>(
      '/v2/model/info',
      'data',
    );
    const keys = await this.every<{
      key_alias?: string | null;
      user_id?: string | null;
      spend?: number | null;
      budget_reset_at?: string | null;
    }>('/key/list', 'keys', { return_full_object: true });
    return {
      modelIds: models.flatMap((model) => model.model_info?.id ?? []),
      keys: keys.flatMap((key) =>
        key.key_alias
          ? {
              alias: key.key_alias,
              owner: key.user_id ?? null,
              spent: isOver(key.budget_reset_at) ? 0 : (key.spend ?? 0),
            }
          : [],
      ),
    };
  }

  private async every<T>(
    path: string,
    field: string,
    params: object = {},
    timeout?: number,
  ): Promise<T[]> {
    const found: T[] = [];
    for (let page = 1, pages = 1; page <= pages; page++) {
      const { data } = await this.http.get<
        Record<string, T[]> & { total_pages?: number }
      >(path, { params: { ...params, page, size: PAGE }, timeout });
      found.push(...(data[field] ?? []));
      pages = data.total_pages ?? 1;
    }
    return found;
  }

  /**
   * New models go in before the old ones leave, so a model whose address or
   * key changed answers all the while.
   */
  async apply(changes: GatewayChanges): Promise<void> {
    if (changes.removeKeys.length) {
      await this.http.post('/key/delete', { key_aliases: changes.removeKeys });
    }
    for (const model of changes.addModels) await this.addModel(model);
    for (const key of changes.addKeys) {
      await this.http.post('/key/generate', {
        ...limitsOf(key),
        key: key.secret,
        key_alias: key.alias,
        spend: key.spent,
        // Without it the count never starts again, and a limit set later would
        // find the use of every month before. Only here: said again, it moves
        // the next start ahead and a count that was due is never cleared.
        budget_duration: '1mo',
      });
    }
    for (const key of changes.updateKeys) {
      await this.http.post('/key/update', {
        ...limitsOf(key),
        key: key.secret,
      });
    }
    for (const id of changes.removeModels) {
      await this.http.post('/model/delete', { id });
    }
  }

  private async addModel(model: GatewayModel): Promise<void> {
    await this.http.post('/model/new', {
      model_name: model.name,
      litellm_params: {
        model: `openai/${model.upstream}`,
        api_base: model.address,
        // The client refuses to call without one, even what asks for none.
        api_key: model.secret ?? 'none',
        input_cost_per_token: model.perToken,
        output_cost_per_token: model.perToken,
      },
      model_info: { id: model.id },
    });
  }

  async usedBy(owner: string, from: string, to: string): Promise<ModelUse[]> {
    const used = new Map<string, ModelUse>();
    for (let page = 1, pages = 1; page <= pages; page++) {
      const { data } = await this.http.get<Activity>('/user/daily/activity', {
        params: {
          start_date: from,
          end_date: to,
          user_id: owner,
          page,
          page_size: PAGE,
        },
      });
      for (const day of data.results ?? []) {
        for (const [model, { metrics }] of Object.entries(
          day.breakdown?.model_groups ?? {},
        )) {
          const sum = used.get(model) ?? {
            model,
            requests: 0,
            failed: 0,
            promptTokens: 0,
            completionTokens: 0,
          };
          sum.requests += metrics?.api_requests ?? 0;
          sum.failed += metrics?.failed_requests ?? 0;
          sum.promptTokens += metrics?.prompt_tokens ?? 0;
          sum.completionTokens += metrics?.completion_tokens ?? 0;
          used.set(model, sum);
        }
      }
      pages = data.metadata?.total_pages ?? 1;
    }
    return [...used.values()].sort((a, b) => a.model.localeCompare(b.model));
  }
}

function limitsOf(key: GatewayKey) {
  return {
    models: key.models,
    max_budget: key.budget,
    user_id: key.owner,
    rpm_limit: key.requestsPerMinute,
    allowed_routes: KEY_ROUTES,
  };
}
