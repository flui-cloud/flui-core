import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  PROVIDER_MODULES,
  ProviderModules,
} from '../../providers/module-host/provider-modules';
import {
  Descriptor,
  ModelsRule,
} from '../../providers/module-host/contract.generated';
import { soundGuide } from '../../providers/module-host/sound-guide';
import { errorText } from '../../shared/utils/error.util';
import { InferenceConnectionDto } from '../dto/inference-connection.dto';
import { ConnectModelOfferDto, ModelOfferDto } from '../dto/model-offer.dto';
import { InferenceClientService } from './inference-client.service';
import { InferenceConnectionService } from './inference-connection.service';

/** The models providers host themselves, each with a key made only for them. */
@Injectable()
export class ModelOffersService {
  constructor(
    private readonly client: InferenceClientService,
    private readonly connections: InferenceConnectionService,
    @Optional()
    @Inject(PROVIDER_MODULES)
    private readonly modules?: ProviderModules,
  ) {}

  async list(): Promise<ModelOfferDto[]> {
    const described = (await this.modules?.described()) ?? [];
    return described.flatMap((descriptor) => offerOf(descriptor) ?? []);
  }

  /** Tried before it is kept: a key that opens nothing is refused here. */
  async connect(
    provider: string,
    { apiKey, isDefault }: ConnectModelOfferDto,
  ): Promise<InferenceConnectionDto> {
    const offer = (await this.list()).find((one) => one.provider === provider);
    if (!offer) {
      throw new NotFoundException(`${provider} has no models to connect`);
    }
    this.connections.assertWritable();
    const { name, baseUrl } = offer;
    const key = apiKey.trim();
    const models = await this.client
      .listModelIds(baseUrl, key)
      .catch((error: unknown) => {
        throw new BadRequestException(whyNot(name, error));
      });
    return this.connections.createOrReplaceKey({
      label: name,
      baseUrl,
      apiKey: key,
      models,
      isDefault,
    });
  }
}

function offerOf({ id, models, beta }: Descriptor): ModelOfferDto | null {
  const field = models?.connection.fields.find(({ key }) => key === 'apiKey');
  if (!models || !field || !reachable(models)) return null;
  const { guide } = models.connection;
  return {
    provider: id,
    name: models.name,
    ...(beta?.includes('models') ? { beta: true } : {}),
    baseUrl: models.endpoint,
    answersFrom: models.answersFrom,
    pricingUrl: models.pricing,
    keyLabel: field.label,
    keyHint: field.hint,
    ...(guide && soundGuide(guide)
      ? { guide: guide as unknown as Record<string, unknown> }
      : {}),
  };
}

function reachable({ endpoint, pricing }: ModelsRule): boolean {
  return [endpoint, pricing].every((url) => url.startsWith('https://'));
}

function whyNot(name: string, error: unknown): string {
  const status = (error as { response?: { status?: number } }).response?.status;
  return status === 401 || status === 403
    ? `${name} refuses this key. Copy it again, or make a new one.`
    : `${name} did not answer: ${errorText(error)}. The key was not saved.`;
}
