jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { BadRequestException, ConflictException } from '@nestjs/common';
import { DestinationReleaseService } from './destination-release.service';
import { DestinationRole } from '../enums/destination-role.enum';

interface Setup {
  dest?: Record<string, unknown>;
  keys?: string[];
  pageSize?: number;
  otherDestinations?: string[];
  restoring?: number;
  links?: Array<{ policyId: string; role: DestinationRole }>;
  linksElsewhere?: Record<string, number>;
  locations?: Array<{ id: string; artifactId: string }>;
  locationsElsewhere?: string[];
  storageDown?: boolean;
  bucketGone?: boolean;
  bucketDeleteThrows?: boolean;
}

const baseDest = {
  id: 'd-1',
  name: 'hetzner-backups',
  provider: 'hetzner_object_storage',
  endpoint: 'https://fsn1.example',
  bucket: 'flui-backups-abcdef123456',
  pathPrefix: 'flui/c-1',
  metadata: { autoProvisioned: true, bucketCreatedByFlui: true },
};

function build(setup: Setup = {}) {
  const dest = { ...baseDest, ...setup.dest };
  const store = [...(setup.keys ?? [])].sort();
  const pageSize = setup.pageSize ?? 1000;
  const order: string[] = [];

  const visible = (creds: { pathPrefix?: string }) =>
    store.filter((k) => !creds.pathPrefix || k.startsWith(creds.pathPrefix));
  const backend = {
    listObjects: jest.fn(
      async (creds: { pathPrefix?: string }, _p: string, token?: string) => {
        if (setup.storageDown) throw new Error('storage unreachable');
        if (setup.bucketGone) {
          throw Object.assign(
            new Error('The specified bucket does not exist'),
            {
              name: 'NoSuchBucket',
            },
          );
        }
        const after = token ? visible(creds).filter((k) => k > token) : null;
        const all = after ?? visible(creds);
        const keys = all.slice(0, pageSize);
        const hasMore = all.length > pageSize;
        return {
          keys,
          hasMore,
          continuationToken: hasMore ? keys.at(-1) : undefined,
        };
      },
    ),
    deleteObjects: jest.fn(async (_c: unknown, keys: string[]) => {
      order.push('objects');
      for (const k of keys) store.splice(store.indexOf(k), 1);
    }),
    getUsage: jest.fn(async (creds: { pathPrefix?: string }) => ({
      objectCount: visible(creds).length,
      bytes: visible(creds).length * 10,
    })),
    abortUploadsUnder: jest.fn(async () => 0),
    deleteBucketIfEmpty: jest.fn(async () => {
      if (setup.bucketDeleteThrows) throw new Error('access denied');
      return store.length === 0;
    }),
  };

  const destinationRepo = {
    findOne: jest.fn(async () => dest),
    find: jest.fn(async () => [
      { id: dest.id },
      ...(setup.otherDestinations ?? []).map((id) => ({ id })),
    ]),
    delete: jest.fn(async () => {
      order.push('destination');
    }),
  };
  const locations = setup.locations ?? [];
  const locationRepo = {
    count: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
      where.artifact ? 0 : locations.length,
    ),
    find: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
      'artifactId' in where
        ? (setup.locationsElsewhere ?? []).map((artifactId) => ({ artifactId }))
        : locations,
    ),
    delete: jest.fn(async () => {
      order.push('locations');
    }),
  };
  const artifactRepo = { delete: jest.fn(async () => undefined) };
  const links = (setup.links ?? []).map((l) => ({
    ...l,
    destinationId: dest.id,
  }));
  const policyLinks = {
    find: jest.fn(async () => links),
    count: jest.fn(async ({ where }: { where: { policyId?: string } }) =>
      where.policyId
        ? (setup.linksElsewhere?.[where.policyId] ?? 0)
        : links.length,
    ),
    delete: jest.fn(async () => undefined),
  };
  const protections = {
    delete: jest.fn(async () => ({ affected: 1 })),
    update: jest.fn(async () => undefined),
  };
  const restoreRepo = { count: jest.fn(async () => setup.restoring ?? 0) };
  const policies = {
    delete: jest.fn(async () => {
      order.push('policy');
    }),
  };

  const service = new DestinationReleaseService(
    destinationRepo as never,
    locationRepo as never,
    artifactRepo as never,
    policyLinks as never,
    protections as never,
    restoreRepo as never,
    {
      toCredentials: () => ({
        bucket: dest.bucket,
        pathPrefix: dest.pathPrefix,
      }),
    } as never,
    { forProvider: () => backend } as never,
    policies as never,
  );
  return {
    service,
    backend,
    store,
    order,
    destinationRepo,
    locationRepo,
    artifactRepo,
    policyLinks,
    protections,
    policies,
  };
}

describe('DestinationReleaseService.release', () => {
  it('refuses a destination Flui did not provision and touches nothing', async () => {
    const h = build({ dest: { metadata: {} }, keys: ['flui/c-1/a'] });

    await expect(h.service.release('d-1')).rejects.toThrow(BadRequestException);
    expect(h.backend.deleteObjects).not.toHaveBeenCalled();
    expect(h.destinationRepo.delete).not.toHaveBeenCalled();
  });

  it('waits for a restore reading from it', async () => {
    const h = build({ restoring: 1, keys: ['flui/c-1/a'] });

    await expect(h.service.release('d-1')).rejects.toThrow(ConflictException);
    expect(h.backend.deleteObjects).not.toHaveBeenCalled();
  });

  it('stops before anything when the storage does not answer', async () => {
    const h = build({
      storageDown: true,
      links: [{ policyId: 'p-1', role: DestinationRole.PRIMARY }],
    });

    await expect(h.service.release('d-1')).rejects.toThrow(
      'storage unreachable',
    );
    expect(h.policies.delete).not.toHaveBeenCalled();
    expect(h.destinationRepo.delete).not.toHaveBeenCalled();
  });

  it('counts a bucket already gone as released, and still forgets the destination and its policies', async () => {
    const h = build({
      bucketGone: true,
      links: [{ policyId: 'p-1', role: DestinationRole.PRIMARY }],
    });

    const result = await h.service.release('d-1');

    expect(result).toMatchObject({
      bucketAlreadyGone: true,
      bucketDeleted: false,
      objectsDeleted: 0,
      destinationRemoved: true,
      error: null,
    });
    expect(h.backend.deleteObjects).not.toHaveBeenCalled();
    expect(h.backend.deleteBucketIfEmpty).not.toHaveBeenCalled();
    expect(h.destinationRepo.delete).toHaveBeenCalled();
  });

  it('deletes only what is under its own folder, page after page', async () => {
    const h = build({
      pageSize: 1,
      keys: ['flui/c-1/db/a', 'flui/c-1/db/b', 'flui/c-10/db/a', 'other/x'],
    });

    const result = await h.service.release('d-1');

    expect(result.objectsDeleted).toBe(2);
    expect(h.store).toEqual(['flui/c-10/db/a', 'other/x']);
    expect(h.backend.abortUploadsUnder).toHaveBeenCalledWith(
      expect.anything(),
      'flui/c-1/',
    );
    expect(result.bucketDeleted).toBe(false);
    expect(result.bucketKeptBecause).toBe('holds_other_data');
    expect(result.destinationRemoved).toBe(true);
  });

  it('deletes the bucket Flui created once nothing is left in it, then the destination', async () => {
    const h = build({ keys: ['flui/c-1/db/a'] });

    const result = await h.service.release('d-1');

    expect(h.backend.deleteBucketIfEmpty).toHaveBeenCalledWith(
      expect.objectContaining({ pathPrefix: undefined }),
    );
    expect(result.bucketDeleted).toBe(true);
    expect(result.bucketKeptBecause).toBeNull();
    expect(h.order).toEqual(['objects', 'destination']);
  });

  it('keeps a bucket Flui found already there', async () => {
    const h = build({
      dest: {
        metadata: { autoProvisioned: true, bucketCreatedByFlui: false },
      },
      keys: ['flui/c-1/db/a'],
    });

    const result = await h.service.release('d-1');

    expect(h.store).toEqual([]);
    expect(h.backend.deleteBucketIfEmpty).not.toHaveBeenCalled();
    expect(result.bucketKeptBecause).toBe('not_created_by_flui');
  });

  it('keeps a bucket another destination still writes to, unless that one is leaving too', async () => {
    const staying = build({ otherDestinations: ['d-2'] });
    const leaving = build({ otherDestinations: ['d-2'] });

    const kept = await staying.service.release('d-1');
    const gone = await leaving.service.release('d-1', new Set(['d-1', 'd-2']));

    expect(kept.bucketKeptBecause).toBe('used_by_another_destination');
    expect(staying.backend.deleteBucketIfEmpty).not.toHaveBeenCalled();
    expect(gone.bucketDeleted).toBe(true);
  });

  it('still removes the destination when the bucket cannot be deleted', async () => {
    const h = build({ bucketDeleteThrows: true });

    const result = await h.service.release('d-1');

    expect(result.bucketKeptBecause).toBe('delete_failed');
    expect(h.destinationRepo.delete).toHaveBeenCalledWith('d-1');
  });

  it('removes the policies that write here first and only unlinks the ones that copy here', async () => {
    const h = build({
      links: [
        { policyId: 'p-primary', role: DestinationRole.PRIMARY },
        { policyId: 'p-copy', role: DestinationRole.REPLICA },
        { policyId: 'p-only-copy', role: DestinationRole.REPLICA },
      ],
      linksElsewhere: { 'p-primary': 1, 'p-copy': 1, 'p-only-copy': 0 },
    });

    const result = await h.service.release('d-1');

    expect(h.policies.delete).toHaveBeenCalledWith('p-primary');
    expect(h.policies.delete).toHaveBeenCalledWith('p-only-copy');
    expect(h.policies.delete).not.toHaveBeenCalledWith('p-copy');
    expect(h.policyLinks.delete).toHaveBeenCalledWith({
      policyId: 'p-copy',
      destinationId: 'd-1',
    });
    expect(result.policiesRemoved).toBe(2);
  });

  it('stops the cluster protections that wrote here', async () => {
    const h = build();

    const result = await h.service.release('d-1');

    expect(h.protections.delete).toHaveBeenCalledWith({ destinationId: 'd-1' });
    expect(h.protections.update).toHaveBeenCalledWith(
      { replicaDestinationId: 'd-1' },
      { replicaDestinationId: null },
    );
    expect(result.protectionsStopped).toBe(1);
  });

  it('forgets the backups held here and keeps the ones with a copy elsewhere', async () => {
    const h = build({
      locations: [
        { id: 'l-1', artifactId: 'art-only-here' },
        { id: 'l-2', artifactId: 'art-copied' },
      ],
      locationsElsewhere: ['art-copied'],
    });

    const result = await h.service.release('d-1');

    expect(h.locationRepo.delete).toHaveBeenCalledWith({
      destinationId: 'd-1',
    });
    const [[deleted]] = h.artifactRepo.delete.mock.calls as unknown as [
      [{ id: { value: string[] } }],
    ];
    expect(deleted.id.value).toEqual(['art-only-here']);
    expect(result.backupsForgotten).toBe(2);
  });
});

describe('DestinationReleaseService.plan', () => {
  it('counts what would go and says the bucket goes too', async () => {
    const h = build({
      keys: ['flui/c-1/db/a', 'flui/c-1/db/b'],
      locations: [{ id: 'l-1', artifactId: 'a-1' }],
      links: [{ policyId: 'p-1', role: DestinationRole.PRIMARY }],
    });

    const plan = await h.service.plan('d-1');

    expect(plan).toMatchObject({
      refusal: null,
      backups: 1,
      policies: 1,
      objects: 2,
      bytes: 20,
      bucketGoes: true,
      bucketKeptBecause: null,
    });
    expect(h.backend.deleteObjects).not.toHaveBeenCalled();
  });

  it('says the bucket stays when something else is stored in it', async () => {
    const h = build({ keys: ['flui/c-1/db/a', 'flui/c-2/db/a'] });

    const plan = await h.service.plan('d-1');

    expect(plan.objects).toBe(1);
    expect(plan.bucketGoes).toBe(false);
    expect(plan.bucketKeptBecause).toBe('holds_other_data');
  });

  it('gives the refusal without reading a destination Flui did not provision', async () => {
    const h = build({
      dest: { metadata: {}, bucket: 'mine' },
      keys: ['flui/c-1/db/a'],
    });

    const plan = await h.service.plan('d-1');

    expect(plan.refusal).toContain('Flui did not provision');
    expect(plan.objects).toBeNull();
    expect(plan.bucketGoes).toBe(false);
    expect(plan.bucketKeptBecause).toBe('not_created_by_flui');
    expect(h.backend.getUsage).not.toHaveBeenCalled();
  });

  it('reports a storage it cannot read instead of failing', async () => {
    const h = build({ storageDown: true });
    h.backend.getUsage.mockRejectedValueOnce(new Error('storage unreachable'));

    const plan = await h.service.plan('d-1');

    expect(plan.error).toBe('storage unreachable');
    expect(plan.bucketGoes).toBe(false);
    expect(plan.bucketKeptBecause).toBe('unreadable');
  });
});
