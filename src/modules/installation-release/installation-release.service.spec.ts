jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { InstallationReleaseService } from './installation-release.service';
import { ClusterStatus } from '../infrastructure/clusters/entities/cluster.entity';

const cluster = (over: Record<string, unknown>) => ({
  status: ClusterStatus.READY,
  clusterType: 'workload',
  deletedAt: null,
  createdAt: new Date('2026-12-01T00:00:00Z'),
  ...over,
});

const ours = (id: string) => ({
  id,
  name: `dest-${id}`,
  bucket: 'flui-backups-abcdef123456',
  pathPrefix: `flui/${id}`,
  metadata: { autoProvisioned: true },
});

const theirs = {
  id: 'd-mine',
  name: 'my-bucket',
  bucket: 'company-backups',
  pathPrefix: 'flui',
  metadata: {},
};

const dnsOutcome = {
  withdrawn: [
    { fqdn: '*.control.example.com', type: 'A', values: ['10.0.0.1'] },
  ],
  failed: [],
  kept: [],
};

function build(
  opts: {
    clusters?: Array<Record<string, unknown>>;
    destinations?: Array<Record<string, unknown>>;
    releaseFails?: string[];
  } = {},
) {
  const clusters = opts.clusters ?? [
    cluster({
      id: 'c-old',
      clusterType: 'control',
      status: ClusterStatus.DELETED,
    }),
    cluster({
      id: 'c-control',
      name: 'control',
      clusterType: 'control',
      createdAt: new Date('2026-12-10T00:00:00Z'),
    }),
    cluster({ id: 'c-work', name: 'work' }),
  ];
  const destinations = opts.destinations ?? [ours('d-1'), ours('d-2'), theirs];
  const dnsRelease = {
    plan: jest.fn(async (list: Array<{ id: string; status: string }>) =>
      list.map((c) => ({
        clusterId: c.id,
        gone: c.status === ClusterStatus.DELETED,
        zones: [],
      })),
    ),
    release: jest.fn(async () => dnsOutcome),
  };
  const destinationRelease = {
    all: jest.fn(async () => destinations),
    planFor: jest.fn(async (d: { id: string }, _leaving: Set<string>) => ({
      destinationId: d.id,
    })),
    releaseFor: jest.fn(
      async (d: { id: string; name: string }, _leaving: Set<string>) => {
        if (opts.releaseFails?.includes(d.id)) throw new Error('storage down');
        return { destinationId: d.id, name: d.name, destinationRemoved: true };
      },
    ),
  };
  const service = new InstallationReleaseService(
    { find: jest.fn(async () => clusters) } as never,
    dnsRelease as never,
    destinationRelease as never,
  );
  return { service, dnsRelease, destinationRelease, clusters };
}

describe('InstallationReleaseService.plan', () => {
  it('names the live control cluster the installation runs on', async () => {
    const h = build();

    const plan = await h.service.plan();

    expect(plan.controlCluster).toEqual({ id: 'c-control', name: 'control' });
  });

  it('leaves out a gone cluster with nothing left to withdraw', async () => {
    const h = build();

    const plan = await h.service.plan();

    expect(plan.clusters.map((c) => c.clusterId)).toEqual([
      'c-control',
      'c-work',
    ]);
    expect(h.dnsRelease.plan).toHaveBeenCalledWith(h.clusters);
  });

  it('plans every destination knowing which of them leave together', async () => {
    const h = build();

    const plan = await h.service.plan();

    expect(plan.destinations).toHaveLength(3);
    const leaving = h.destinationRelease.planFor.mock
      .calls[0][1] as Set<string>;
    expect([...leaving].sort()).toEqual(['d-1', 'd-2']);
  });
});

describe('InstallationReleaseService.release', () => {
  it('always withdraws DNS for every cluster it knows, gone ones included', async () => {
    const h = build();

    const result = await h.service.release({ deleteBackups: false });

    expect(h.dnsRelease.release).toHaveBeenCalledWith(h.clusters);
    expect(result.dns).toBe(dnsOutcome);
  });

  it('keeps every backup when asked to', async () => {
    const h = build();

    const result = await h.service.release({ deleteBackups: false });

    expect(h.destinationRelease.releaseFor).not.toHaveBeenCalled();
    expect(result.backups.deleted).toBe(false);
    expect(result.backups.kept.map((k) => k.destinationId)).toEqual([
      'd-1',
      'd-2',
      'd-mine',
    ]);
    expect(result.backups.kept[0].reason).toBe('Backups were kept, as asked.');
  });

  it('deletes the backups Flui provisioned and leaves a bucket somebody connected', async () => {
    const h = build();

    const result = await h.service.release({ deleteBackups: true });

    expect(
      h.destinationRelease.releaseFor.mock.calls.map(([d]) => d.id),
    ).toEqual(['d-1', 'd-2']);
    const leaving = h.destinationRelease.releaseFor.mock
      .calls[0][1] as Set<string>;
    expect([...leaving].sort()).toEqual(['d-1', 'd-2']);
    expect(result.backups.kept).toEqual([
      expect.objectContaining({
        destinationId: 'd-mine',
        reason: expect.stringContaining('Flui did not provision'),
      }),
    ]);
  });

  it('carries on past a destination it cannot empty and says why', async () => {
    const h = build({ releaseFails: ['d-1'] });

    const result = await h.service.release({ deleteBackups: true });

    expect(result.backups.destinations).toEqual([
      expect.objectContaining({
        destinationId: 'd-1',
        destinationRemoved: false,
        error: 'storage down',
      }),
      expect.objectContaining({
        destinationId: 'd-2',
        destinationRemoved: true,
      }),
    ]);
  });
});
