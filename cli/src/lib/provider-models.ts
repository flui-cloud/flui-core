import { ApiClient, ApiError } from './api-client';
import { ConnectionGuide } from './connection-guide';
import { CredentialField } from './installation-providers';

/** Models a provider hosts, as the installation describes them. */
export interface ModelOffer {
  provider: string;
  name: string;
  beta?: boolean;
  answersFrom: string;
  pricingUrl: string;
  keyLabel: string;
  keyHint: string;
  guide?: ConnectionGuide;
}

interface ConnectedModels {
  label: string;
  models: string[];
}

const OFFERS = '/inference/offers';

export class ProviderModels {
  constructor(private readonly api: ApiClient) {}

  async offer(provider: string): Promise<ModelOffer> {
    const offers = await this.api
      .get<ModelOffer[]>(OFFERS)
      .catch((error: unknown) => {
        const older = error instanceof ApiError && error.statusCode === 404;
        throw older
          ? new Error(
              'This installation cannot connect the models of a provider yet: update Flui first.',
            )
          : error;
      });
    const found = offers.find((one) => one.provider === provider);
    if (found) return found;
    throw new Error(
      `Flui knows no models at ${provider}. It knows them at: ${offers.map((one) => one.provider).join(', ') || 'no provider'}.`,
    );
  }

  connect(provider: string, apiKey: string): Promise<ConnectedModels> {
    return this.api.post(`${OFFERS}/${encodeURIComponent(provider)}/connect`, {
      apiKey,
    });
  }
}

export function modelsKeyField(offer: ModelOffer): CredentialField {
  return {
    key: 'apiKey',
    label: offer.keyLabel,
    hint: offer.keyHint,
    secret: true,
    required: true,
  };
}

export function aboutModels({ answersFrom, pricingUrl }: ModelOffer): string {
  return `You pay for what you use. Answers come from ${answersFrom}. Prices: ${pricingUrl}`;
}

export function modelsLines({ label, models }: ConnectedModels): string[] {
  return [
    `Models    ${label}`,
    ...(models.length > 0
      ? models.map((model) => `          ${model}`)
      : ['          it answered without naming a model for conversations']),
  ];
}
