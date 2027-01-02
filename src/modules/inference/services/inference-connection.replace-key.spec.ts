jest.mock('@kubernetes/client-node', () => ({}));

import { InferenceConnectionService } from './inference-connection.service';

const NEW_KEY = {
  label: 'Acme Models',
  baseUrl: 'https://models.acme.example/v1',
  apiKey: 'new',
  models: ['large'],
};
const connected = {
  id: 'old',
  label: NEW_KEY.label,
  base_url: NEW_KEY.baseUrl,
  owner_user_id: null,
  is_default: true,
};

describe('a new key for the models a provider hosts', () => {
  const repository = {
    findAll: jest.fn(),
    create: jest.fn(async () => ({ id: 'new' })),
    replaceKey: jest.fn(async (one: object) => one),
    clearDefaultFor: jest.fn(),
    prefixTaken: jest.fn(async () => false),
  };
  const service = new InferenceConnectionService(
    repository as never,
    { encryptKeyToString: (key: string) => `sealed ${key}` } as never,
    { isHostedMode: () => false } as never,
    {} as never,
    {} as never,
    {} as never,
  );

  beforeEach(() => jest.clearAllMocks());

  it('takes the place of the old one, which stays the default', async () => {
    repository.findAll.mockResolvedValue([connected]);
    expect(await service.createOrReplaceKey(NEW_KEY)).toMatchObject({
      id: 'old',
    });
    expect(repository.replaceKey).toHaveBeenCalledWith(connected, {
      encryptedApiKey: 'sealed new',
      models: ['large'],
      isDefault: true,
    });
    expect(repository.create).not.toHaveBeenCalled();
  });

  it.each([
    ['of one person', { owner_user_id: 'someone' }],
    ['added by hand under another name', { label: 'Mine' }],
    ['to another address', { base_url: 'https://other.example/v1' }],
  ])('leaves alone a connection %s', async (_which, over) => {
    repository.findAll.mockResolvedValue([{ ...connected, ...over }]);
    expect(await service.createOrReplaceKey(NEW_KEY)).toMatchObject({
      id: 'new',
    });
    expect(repository.replaceKey).not.toHaveBeenCalled();
  });
});
