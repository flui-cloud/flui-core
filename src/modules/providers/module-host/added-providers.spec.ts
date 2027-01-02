import { isKnownProvider } from '../core/known-providers';
import { AddedProviders } from './added-providers';
import { Descriptor } from './contract.generated';
import { InstalledModule } from './module-library';
import { MemoryOperationStore, OperationStore } from './operation-runner';
import { ProviderModules } from './provider-modules';

const described = (id: string, over: Partial<Descriptor> = {}) =>
  ({
    id,
    name: id,
    version: '0.1.0',
    methods: ['servers.create'],
    connection: {
      fields: [{ key: 'token', required: true, savedAs: 'apiKey' }],
    },
    ...over,
  }) as unknown as Descriptor;

const modulesOf = (
  list: () => Promise<InstalledModule[]>,
  journal: OperationStore = new MemoryOperationStore(),
) =>
  new ProviderModules({
    enabled: [],
    library: { list } as never,
    journal,
    installation: async () => 'installation-a',
  });

const credentials = {
  getActiveApiToken: async () => 'FAKEVULTRKEY0123456789',
} as never;

describe('the providers that come with a module', () => {
  it('leaves out the ones Flui has code for', async () => {
    const found = await AddedProviders.find(
      modulesOf(async () =>
        [
          described('ovh'),
          described('north'),
          described('north', { version: '0.0.9' }),
          described('south', {
            methods: ['servers.create', 'firewalls.create'],
          } as never),
          described('east', {
            connection: { fields: [{ key: 'json', required: true }] },
          } as never),
        ].map((descriptor) => ({ descriptor, path: '/none' })),
      ),
      { credentials },
    );
    expect(found.providers).toEqual(['north', 'south', 'east']);
    expect(found.firewalls.map(({ provider }) => provider)).toEqual(['south']);
    expect(isKnownProvider('north')).toBe(true);
    expect(isKnownProvider('east')).toBe(true);
  });

  it('takes the domains of a provider Flui has code for, and nothing else', async () => {
    const descriptor = described('ovh', {
      methods: ['servers.create', 'dns.set'],
      dns: { keyRequired: true, connection: { fields: [] } },
    } as never);
    const ovh = { descriptor, has: () => true } as never;
    const found = await AddedProviders.find(undefined, { credentials }, [
      ovh,
      null,
    ]);
    expect(found.dns.map(({ provider }) => provider)).toEqual(['ovh']);
    expect(found.providers).toEqual([]);
    expect(found.cloud).toEqual([]);
  });

  it('starts without them when they cannot be read', async () => {
    const found = await AddedProviders.find(
      modulesOf(async () => {
        throw new Error('no such folder');
      }),
      { credentials },
    );
    expect(found.providers).toEqual([]);
    expect(
      (await AddedProviders.find(undefined, { credentials })).cloud,
    ).toEqual([]);
  });
});
