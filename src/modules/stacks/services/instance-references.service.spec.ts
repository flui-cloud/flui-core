import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackEntity } from '../entities/stack.entity';
import { InstanceReferencesService } from './instance-references.service';

describe('an install used by its id', () => {
  const outcome = async (
    user: { stackInstanceId: string | null },
    installSpace: string | null,
    onCopy?: 'share' | 'ask',
  ) => {
    const live = { deletedAt: null };
    const tables = new Map<unknown, MemoryRepository<object>>([
      [
        CatalogInstallEntity,
        new MemoryRepository([
          { id: 'z', displayName: 'Zitadel', stackInstanceId: installSpace },
        ]),
      ],
      [
        ApplicationEntity,
        new MemoryRepository([
          { id: 'zapp', metadata: { catalogInstallId: 'z' }, ...live },
        ]),
      ],
      [ApplicationServiceEntity, new MemoryRepository()],
      [StackInstanceEntity, new MemoryRepository([{ id: 'i1', stackId: 's' }])],
      [
        StackEntity,
        new MemoryRepository([
          {
            id: 's',
            sharedDependencies: onCopy
              ? [{ name: 'login', applicationId: 'zapp', onCopy }]
              : [],
          },
        ]),
      ],
    ]);
    const service = new InstanceReferencesService({
      manager: {
        find: (entity: unknown, query: never) =>
          tables.get(entity)!.find(query),
        findOne: (entity: unknown, query: never) =>
          tables.get(entity)!.findOne(query),
      },
    } as never);
    return service.assertMayUseInstall(user, 'z').then(
      () => 'used',
      (error: Error) => error.message,
    );
  };
  const permanent = { stackInstanceId: null };
  const inside = { stackInstanceId: 'i1' };

  it('stays in its own space', async () => {
    expect(await outcome(permanent, null)).toBe('used');
    expect(await outcome(inside, 'i1')).toBe('used');
    expect(await outcome(permanent, 'i1')).toContain('goes away with it');
    expect(await outcome(inside, 'i2')).toContain('outside this temporary');
    expect(await outcome(inside, null)).toContain('outside this temporary');
  });

  it('is reached from an instance only when the stack shares it', async () => {
    expect(await outcome(inside, null, 'share')).toBe('used');
    expect(await outcome(inside, null, 'ask')).toContain('outside');
  });
});
