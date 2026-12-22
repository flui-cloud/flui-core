import type { INestApplicationContext } from '@nestjs/common';
import { ProviderFactory } from 'src/modules/providers/core/factories/provider.factory';
import { CloudProvider } from 'src/modules/providers/enums/cloud-provider.enum';

/**
 * Asked of the provider with this computer's credentials: before an
 * installation exists there is no API to ask.
 */
export async function nodeSizesFromProvider(
  app: INestApplicationContext,
  provider: CloudProvider,
) {
  const service = app.get(ProviderFactory).getProvider(provider);
  if (!service.getNodeSizes) {
    throw new Error(`${provider} does not list its server types`);
  }
  return service.getNodeSizes(true);
}
