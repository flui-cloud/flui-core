jest.mock('@kubernetes/client-node', () => ({}));

import { InstancesService } from './instances.service';

const ID = '440efa0f-a8f5-4a74-b6f1-4657277a7204';

function build(clusterProvider: string | null) {
  const asked: string[] = [];
  const service = new InstancesService(
    ...([
      {
        getProvider: (name: string) => ({
          listInstances: async () => {
            asked.push(name);
            return [];
          },
        }),
      },
      {
        buildKey: () => 'key',
        wrap: (_key: string, read: () => Promise<unknown>) => read(),
      },
      {
        findActiveProviders: async () => [
          { provider: 'hetzner' },
          { provider: 'ovh' },
        ],
      },
      {
        findOne: async () =>
          clusterProvider ? { id: ID, provider: clusterProvider } : null,
        find: async () => [],
      },
    ] as unknown as ConstructorParameters<typeof InstancesService>),
  );
  return { service, asked };
}

describe('InstancesService', () => {
  it.each([
    [
      'the servers of a cluster, only its provider',
      'ovh',
      { clusterId: ID },
      ['ovh'],
    ],
    [
      'a cluster it does not know, all of them',
      null,
      { clusterId: ID },
      ['hetzner', 'ovh'],
    ],
    [
      'a cluster on servers of the person’s own, all of them',
      'byos',
      { clusterId: ID },
      ['hetzner', 'ovh'],
    ],
    ['every server, all of them', 'ovh', {}, ['hetzner', 'ovh']],
    [
      'a named provider, that one',
      'ovh',
      { clusterId: ID, provider: 'hetzner' },
      ['hetzner'],
    ],
  ])('asks for %s', async (_what, provider, filters, expected) => {
    const { service, asked } = build(provider);

    await service.listInstances(filters);

    expect(asked).toEqual(expected);
  });
});
