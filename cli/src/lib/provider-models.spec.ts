import { ApiClient, ApiError } from './api-client';
import { ProviderModels, modelsLines } from './provider-models';

const acme = { provider: 'acme', name: 'Acme Models' };
const withApi = (api: Partial<Record<'get' | 'post', jest.Mock>>) =>
  new ProviderModels(api as unknown as ApiClient);

describe('the models of a provider', () => {
  it('are found by the name of the provider', async () => {
    const models = withApi({ get: jest.fn(async () => [acme]) });
    await expect(models.offer('acme')).resolves.toBe(acme);
    await expect(models.offer('other')).rejects.toThrow(
      'Flui knows no models at other. It knows them at: acme.',
    );
  });

  it('ask for an update where the installation is older', async () => {
    const get = jest.fn(async () => {
      throw new ApiError('Cannot GET /inference/offers', 404);
    });
    await expect(withApi({ get }).offer('acme')).rejects.toThrow(
      'update Flui first',
    );
  });

  it('are connected with the key alone', async () => {
    const post = jest.fn(async () => ({ label: 'Acme', models: ['large'] }));
    const connected = await withApi({ post }).connect('acme', 'key');
    expect(post).toHaveBeenCalledWith('/inference/offers/acme/connect', {
      apiKey: 'key',
    });
    expect(modelsLines(connected)).toEqual([
      'Models    Acme',
      '          large',
    ]);
  });
});
