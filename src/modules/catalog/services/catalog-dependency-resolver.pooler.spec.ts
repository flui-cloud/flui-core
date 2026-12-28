jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { CatalogDependencyResolverService } from './catalog-dependency-resolver.service';
import { DependencyMode } from '../enums/dependency-mode.enum';

describe('a dedicated dependency and the pooler', () => {
  it('installs the block without a pooler, since its dependent is wired with the direct host', async () => {
    const installBuildingBlock = jest.fn(async () => {
      throw new Error('stop here');
    });
    const resolver = new CatalogDependencyResolverService(
      {} as never,
      {} as never,
      {} as never,
      { installBuildingBlock } as never,
    );

    await expect(
      resolver.resolveAll(
        [{ ref: 'postgresql', as: 'db' }],
        [{ alias: 'db', mode: DependencyMode.DEDICATED }] as never,
        'c1',
        'u1',
        'u1@example.com',
        { projectId: 'p1' },
      ),
    ).rejects.toThrow('stop here');

    expect(installBuildingBlock).toHaveBeenCalledWith(
      'postgresql',
      'c1',
      'u1',
      'u1@example.com',
      'p1',
      { pooler: false },
      false,
    );
  });
});

describe('a dependency of an install made for a temporary instance', () => {
  const place = { stackInstanceId: 'i1', componentName: 'wiki' };
  const block = (stackInstanceId: string | null) => ({
    id: 'db-1',
    name: 'pg',
    clusterId: 'c1',
    status: 'running',
    stackInstanceId,
    env: [],
    labels: { 'flui.cloud/catalog-app': 'postgresql' },
  });

  it('is installed in the instance, named after what needs it', async () => {
    const installBuildingBlock = jest.fn(async () => {
      throw new Error('stop here');
    });
    const resolver = new CatalogDependencyResolverService(
      {} as never,
      {} as never,
      {} as never,
      { installBuildingBlock } as never,
    );

    await expect(
      resolver.resolveAll(
        [{ ref: 'postgresql', as: 'db' }],
        [{ alias: 'db', mode: DependencyMode.DEDICATED }] as never,
        'c1',
        'u1',
        'u1@example.com',
        { projectId: 'p1', place },
      ),
    ).rejects.toThrow('stop here');

    expect(installBuildingBlock).toHaveBeenCalledWith(
      'postgresql',
      'c1',
      'u1',
      'u1@example.com',
      { stackInstanceId: 'i1', componentName: 'wiki-db' },
      { pooler: false },
      false,
    );
  });

  it.each([
    ['an instance cannot use one outside it', null, place, 'outside this'],
    ['nor one of another instance', 'i2', place, 'outside this'],
    [
      'nothing permanent can use one of an instance',
      'i1',
      undefined,
      'goes away',
    ],
  ])('%s', async (_what, owner, at, message) => {
    const resolver = new CatalogDependencyResolverService(
      { findById: async () => block(owner) } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      resolver.resolveAll(
        [{ ref: 'postgresql', as: 'db', reuseExisting: true }],
        [
          {
            alias: 'db',
            mode: DependencyMode.REUSE_EXISTING,
            existingApplicationId: 'db-1',
          },
        ] as never,
        'c1',
        'u1',
        'u1@example.com',
        { projectId: 'p1', place: at },
      ),
    ).rejects.toThrow(message);
  });
});
