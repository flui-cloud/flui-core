jest.mock('@kubernetes/client-node', () => ({}));

import { PlatformReadinessService } from './platform-readiness.service';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';

function harness(opts: {
  finishedAt?: Date;
  appAt?: Date;
  undecided?: number;
}) {
  const policy = {
    id: 'p1',
    enabled: true,
    engineClass: BackupEngineClass.PLATFORM,
    metadata: { platform: { recipient: 'age1abc' } },
    createdAt: new Date('2026-12-01T00:00:00Z'),
    destinations: [
      {
        enabled: true,
        destination: {
          name: 'offsite',
          provider: StorageBackendProvider.SCALEWAY_OBJECT_STORAGE,
        },
      },
      {
        enabled: false,
        destination: {
          name: 'retired',
          provider: StorageBackendProvider.HETZNER_OBJECT_STORAGE,
        },
      },
    ],
  };
  const settleReadiness = jest.fn().mockResolvedValue(undefined);
  const forClusters = jest.fn(
    async () =>
      new Map([
        ['c2', Array.from({ length: opts.undecided ?? 0 }, () => ({}))],
      ]),
  );
  const svc = new PlatformReadinessService(
    {
      find: async () => [policy],
      findOne: async () => policy,
    } as never,
    {
      find: async () => [
        { id: 'c1', clusterType: 'control', provider: 'hetzner' },
        { id: 'c2', clusterType: 'workload', provider: 'hetzner' },
      ],
    } as never,
    {
      findOne: async () => (opts.appAt ? { createdAt: opts.appAt } : null),
    } as never,
    { findOne: async () => null } as never,
    {
      findLastCompletedByPolicy: async () =>
        opts.finishedAt ? { finishedAt: opts.finishedAt } : null,
    } as never,
    { forClusters } as never,
    { settleReadiness } as never,
  );
  return { svc, settleReadiness, forClusters };
}

describe('PlatformReadinessService', () => {
  it('is ready when the last good backup is newer than anything added', async () => {
    const h = harness({
      finishedAt: new Date('2026-12-20T03:00:00Z'),
      appAt: new Date('2026-12-19T00:00:00Z'),
    });
    const result = await h.svc.check(new Date('2026-12-20T10:00:00Z'));
    expect(result.ready).toBe(true);
    expect(result.conditions.find((c) => c.id === 'destination')?.says).toBe(
      'It writes to offsite',
    );
    expect(h.forClusters).toHaveBeenCalledWith(['c1', 'c2']);
  });

  it('alerts with the conditions that fail', async () => {
    const h = harness({
      finishedAt: new Date('2026-12-20T03:00:00Z'),
      appAt: new Date('2026-12-20T05:00:00Z'),
      undecided: 2,
    });
    await h.svc.watch(new Date('2026-12-21T12:00:00Z'));
    const failing = h.settleReadiness.mock.calls[0][0] as Array<{ id: string }>;
    expect(failing.map((c) => c.id)).toEqual(['fresh-backup', 'decisions']);
  });
});
