jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { BackupPoliciesService } from './backup-policies.service';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import { BackupScope } from '../enums/backup-scope.enum';
import { DestinationRole } from '../enums/destination-role.enum';

/**
 * Every policy was saved with `{}` as its metadata, so
 * `backup enable volumes --exclude` excluded nothing and a MariaDB policy
 * never kept the generation its history is written under.
 */
describe('what a backup policy remembers', () => {
  const make = () => {
    const created: any[] = [];
    const repo = {
      create: jest.fn((p: any) => {
        created.push(p);
        return p;
      }),
      save: jest.fn(async (p: any) => ({ ...p, id: 'p1' })),
      saveDestinations: jest.fn(async () => []),
      findById: jest.fn(async () => ({ id: 'p1', destinations: [] })),
    };
    const placement = { assertOffProvider: jest.fn(async () => undefined) };
    const service = new BackupPoliciesService(
      repo as any,
      placement as any,
      {} as any,
      {} as any,
    );
    return { service, created, placement, repo };
  };

  const dto = (metadata: any) => ({
    name: 'n',
    clusterId: 'c',
    engineClass: BackupEngineClass.VOLUME_COPY,
    scope: BackupScope.APPLICATIONS,
    scopeSelector: { applicationIds: ['a'] },
    destinations: [{ destinationId: 'd', role: DestinationRole.PRIMARY }],
    metadata,
  });

  it('keeps the options a person set', async () => {
    const { service, created } = make();
    await service.create(
      'u',
      dto({ excludeVolumes: ['cache'], pauseDuringCopy: true }) as any,
    );
    expect(created[0].metadata).toEqual({
      excludeVolumes: ['cache'],
      pauseDuringCopy: true,
    });
  });

  it("keeps Flui's own facts, and never takes them from the request", async () => {
    const { service, created } = make();
    await service.create('u', dto({ generation: 'forged' }) as any, {
      generation: 'g1',
    });
    expect(created[0].metadata).toEqual({ generation: 'g1' });
  });

  it('remembers a destination at the cluster provider the person accepted, and checks with it', async () => {
    const { service, created, placement } = make();
    await service.create('u', dto({ sameProviderAck: true }) as any);
    expect(created[0].metadata).toEqual({ sameProviderAck: true });
    expect(placement.assertOffProvider).toHaveBeenCalledWith(
      'c',
      'd',
      true,
      false,
    );
  });

  it('checks a platform policy against the provider of its cluster too', async () => {
    const { service, placement } = make();
    await service.create('u', {
      ...dto(undefined),
      engineClass: BackupEngineClass.PLATFORM,
      scope: BackupScope.CLUSTER_ALL,
      scopeSelector: undefined,
    } as any);
    expect(placement.assertOffProvider).toHaveBeenCalledWith(
      'c',
      'd',
      false,
      false,
    );
  });

  it('lets any policy accept or withdraw a destination at its cluster provider, but keeps volume options to volume copies', async () => {
    const { service, repo } = make();
    (repo as any).update = jest.fn(async () => undefined);
    repo.findById.mockResolvedValue({
      id: 'p1',
      engineClass: BackupEngineClass.PLATFORM,
      metadata: { platform: { recipient: 'age1x' } },
      destinations: [],
    } as any);
    await service.updateOptions('p1', { sameProviderAck: true });
    expect((repo as any).update).toHaveBeenCalledWith('p1', {
      metadata: { platform: { recipient: 'age1x' }, sameProviderAck: true },
    });
    await expect(
      service.updateOptions('p1', { keepMonthly: true }),
    ).rejects.toThrow('Only a volume-copy policy');
  });
});

describe('deleting a backup policy', () => {
  it('closes the alert that was open for it, once it is gone', async () => {
    const order: string[] = [];
    const policy = { id: 'p1', engineClass: BackupEngineClass.VOLUME_COPY };
    const service = new BackupPoliciesService(
      {
        findById: async () => policy,
        clusterGone: async () => false,
        delete: async () => order.push('deleted'),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {
        policyDeleted: async (p: unknown) => {
          expect(p).toBe(policy);
          order.push('alert closed');
        },
      } as any,
    );
    await service.delete('p1');
    expect(order).toEqual(['deleted', 'alert closed']);
  });

  const databasePolicy = (gone: boolean) => {
    const disable = jest.fn(async () => undefined);
    const remove = jest.fn(async () => undefined);
    const service = new BackupPoliciesService(
      {
        findById: async () => ({
          id: 'p1',
          clusterId: 'c1',
          engineClass: BackupEngineClass.DATABASE,
          engine: 'postgresql',
          scopeSelector: { applicationIds: ['a1'] },
        }),
        clusterGone: async () => gone,
        delete: remove,
      } as any,
      {} as any,
      {} as any,
      { supports: () => true, forEngine: () => ({ disable }) } as any,
      { policyDeleted: async () => undefined } as any,
    );
    return { service, disable, remove };
  };

  it('stops the database from sending its changes', async () => {
    const { service, disable, remove } = databasePolicy(false);
    await service.delete('p1');
    expect(disable).toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith('p1');
  });

  it('does not wait for a cluster that is gone', async () => {
    const { service, disable, remove } = databasePolicy(true);
    await service.delete('p1');
    expect(disable).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith('p1');
  });
});

it('closes the alerts of a policy that is paused', async () => {
  const policy = { id: 'p1', name: 'nightly' };
  const policyStopped = jest.fn(async () => undefined);
  const service = new BackupPoliciesService(
    { findById: async () => policy, update: jest.fn() } as any,
    {} as any,
    {} as any,
    {} as any,
    { policyStopped } as any,
  );
  await service.pause('p1');
  expect(policyStopped).toHaveBeenCalledWith(policy, 'was paused');
});
