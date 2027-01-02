jest.mock('@kubernetes/client-node', () => ({}));

import { ModelOffersService } from './model-offers.service';

const field = { key: 'apiKey', label: 'Token', hint: 'Console → Models' };
const acme = {
  id: 'acme',
  models: {
    name: 'Acme Models',
    endpoint: 'https://models.acme.example/v1',
    answersFrom: 'Norway',
    pricing: 'https://acme.example/prices',
    connection: { fields: [field] },
  },
};

describe('the models a provider hosts', () => {
  const client = { listModelIds: jest.fn() };
  const connections = {
    assertWritable: jest.fn(),
    createOrReplaceKey: jest.fn(),
  };
  const offers = (...described: unknown[]) =>
    new ModelOffersService(
      client as never,
      connections as never,
      { described: async () => described } as never,
    );

  beforeEach(() => jest.resetAllMocks());

  it('are listed with where they answer from, and only when declared', async () => {
    expect(await offers(acme, { id: 'plain' }).list()).toEqual([
      {
        provider: 'acme',
        name: 'Acme Models',
        baseUrl: 'https://models.acme.example/v1',
        answersFrom: 'Norway',
        pricingUrl: 'https://acme.example/prices',
        keyLabel: 'Token',
        keyHint: 'Console → Models',
      },
    ]);
  });

  it('are left out when the key would travel in the open', async () => {
    const open = { ...acme.models, endpoint: 'http://models.acme.example/v1' };
    expect(await offers({ ...acme, models: open }).list()).toEqual([]);
  });

  it('are connected at the address of the module, not as the default', async () => {
    client.listModelIds.mockResolvedValue(['large']);
    await offers(acme).connect('acme', { apiKey: ' key \n' });
    expect(client.listModelIds).toHaveBeenCalledWith(
      'https://models.acme.example/v1',
      'key',
    );
    expect(connections.createOrReplaceKey).toHaveBeenCalledWith({
      label: 'Acme Models',
      baseUrl: 'https://models.acme.example/v1',
      apiKey: 'key',
      models: ['large'],
      isDefault: undefined,
    });
  });

  it('are sent no key where connections cannot be changed', async () => {
    connections.assertWritable.mockImplementation(() => {
      throw new Error('managed by Flui');
    });
    await expect(
      offers(acme).connect('acme', { apiKey: 'key' }),
    ).rejects.toThrow('managed by Flui');
    expect(client.listModelIds).not.toHaveBeenCalled();
  });

  it.each([
    [{ response: { status: 401 } }, 'refuses this key'],
    [{ response: { status: 403 } }, 'refuses this key'],
    [new Error('timeout'), 'did not answer: timeout'],
  ])('keep no key that does not work', async (error, said) => {
    client.listModelIds.mockRejectedValue(error);
    await expect(
      offers(acme).connect('acme', { apiKey: 'key' }),
    ).rejects.toThrow(said);
    expect(connections.createOrReplaceKey).not.toHaveBeenCalled();
  });

  it('are not found at a provider without any', async () => {
    await expect(
      offers(acme).connect('other', { apiKey: 'key' }),
    ).rejects.toThrow('other has no models to connect');
  });
});
