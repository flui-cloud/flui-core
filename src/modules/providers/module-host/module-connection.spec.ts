import { CredentialType } from '../../management/entities/credentials.entity';
import { Descriptor } from './contract.generated';
import { ModuleCapabilities } from './module-capabilities';
import { connectionFrom } from './module-connection';
import { NoSavedKeyException } from '../utils/no-saved-key.exception';
import { ModuleGateway } from './provider-modules';

const field = (key: string, over: object = {}) => ({
  key,
  label: key,
  secret: false,
  required: true,
  format: 'text',
  ...over,
});
const descriptor = (...fields: object[]) =>
  ({
    id: 'north',
    name: 'North',
    methods: [],
    links: {},
    firewall: {},
    machines: {},
    connection: { fields },
  }) as unknown as Descriptor;

const ownNames = descriptor(
  field('tenant'),
  field('clientSecret', { secret: true, savedAs: 'secretKey' }),
  field('group', { required: false }),
);

describe('the account of a provider with its own field names', () => {
  it('is passed on under those names, secrets apart', () => {
    expect(
      connectionFrom(
        ownNames,
        { tenant: 't', clientSecret: 's' },
        { address: 'a' },
      ),
    ).toEqual({
      id: 'north',
      secrets: { clientSecret: 's' },
      settings: { address: 'a', tenant: 't' },
    });
  });

  it('is read whole when the module is called', async () => {
    const call = jest.fn().mockResolvedValue({ account: {} });
    const gateway = new ModuleGateway(
      ownNames,
      { call } as never,
      {} as never,
      {
        credentials: {
          getActiveFields: async () => ({ tenant: 't', clientSecret: 's' }),
        } as never,
      },
    );
    expect(await gateway['connection']()).toMatchObject({
      secrets: { clientSecret: 's' },
      settings: { tenant: 't' },
    });
  });

  it('still works when a newer module asks for one field more', async () => {
    const gateway = new ModuleGateway(
      descriptor(
        field('token', { secret: true, savedAs: 'apiKey' }),
        field('team'),
      ),
      {} as never,
      {} as never,
      {
        credentials: {
          getActiveFields: async () => {
            throw new NoSavedKeyException('none');
          },
          getActiveApiToken: async () => 'k',
        } as never,
      },
    );
    expect(await gateway['connection']()).toMatchObject({
      secrets: { token: 'k' },
      settings: {},
    });
  });

  it('is asked for field by field, and refused when it does not fit', async () => {
    const capabilities = new ModuleCapabilities({
      descriptor: ownNames,
      has: () => false,
    } as never);
    expect(capabilities.getStaticCapabilities().credentialType).toBe('fields');
    const check = (fields: Record<string, string>) =>
      capabilities.validateCredentials({
        provider: 'north' as never,
        type: CredentialType.FIELDS,
        fields,
      });
    expect(await check({ tenant: 't' })).toMatchObject({
      success: false,
      message: expect.stringContaining('clientSecret'),
    });
    expect(
      await check({ tenant: 't', clientSecret: 's', other: 'x' }),
    ).toMatchObject({
      success: false,
      message: expect.stringContaining('other'),
    });
  });
});

it('keeps the names Flui has always saved when every required field has one', () => {
  expect(
    connectionFrom(
      descriptor(field('token', { secret: true, savedAs: 'apiKey' })),
      { apiKey: 'k' },
    ),
  ).toEqual({ id: 'north', secrets: { token: 'k' }, settings: {} });
});
