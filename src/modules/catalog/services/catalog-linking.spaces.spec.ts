jest.mock('@kubernetes/client-node', () => ({}));

import { codeOf } from '../../stacks/testing/stack-world';
import { CatalogLinkingService } from './catalog-linking.service';

const link = (client: string | null, block: string | null) =>
  new CatalogLinkingService(
    {
      findById: async () => ({
        id: 'pg',
        displayName: 'PostgreSQL',
        clusterId: 'c1',
        stackInstanceId: block,
        applicationIds: ['pg-app'],
        catalogAppDefinitionId: 'def',
      }),
    } as never,
    {
      findById: async () => ({
        slug: 'postgresql',
        manifest: { spec: { ports: [{ internal: 5432 }], env: [] } },
      }),
    } as never,
    {
      findById: async () => ({ id: 'pg-app', slug: 'pg', k8sNamespace: 'n' }),
    } as never,
    {} as never,
  ).resolveLinkedEnv({ clusterId: 'c1', stackInstanceId: client }, 'pg', [
    {
      ref: 'postgresql',
      envMapping: [{ name: 'PGHOST', fromService: 'host' }],
    },
  ] as never);

describe('connecting a client to a database', () => {
  it.each([
    ['both are permanent', null, null],
    ['both are in the same temporary instance', 'i1', 'i1'],
  ])('works when %s', async (_what, client, block) => {
    await expect(link(client, block)).resolves.toEqual([
      expect.objectContaining({ name: 'PGHOST' }),
    ]);
  });

  it.each([
    ['a permanent database from an instance', 'i1', null, /outside this/],
    ['a database of another instance', 'i1', 'i2', /outside this/],
    ['a database of an instance from outside', null, 'i1', /goes away/],
  ])('refuses %s', async (_what, client, block, message) => {
    const refused = link(client, block);
    expect(await codeOf(refused)).toBe(400);
    await expect(link(client, block)).rejects.toThrow(message);
  });
});
