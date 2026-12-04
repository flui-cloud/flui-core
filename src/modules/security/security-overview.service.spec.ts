jest.mock('@kubernetes/client-node', () => ({}));
import { SecurityOverviewService } from './security-overview.service';
import { NO_SIGN_INS } from './security-overview.core';

describe('SecurityOverviewService', () => {
  const calls: string[] = [];
  const feed = {
    feed: jest.fn(async (force: boolean) => {
      calls.push(`file${force ? ' (check)' : ''}`);
      return null;
    }),
    forCluster: jest.fn(async () => {
      calls.push('cluster');
      return { images: [] };
    }),
  };
  const repo = (value: unknown) => ({
    find: jest.fn().mockResolvedValue(value),
    findOne: jest.fn().mockResolvedValue(null),
    count: jest.fn().mockResolvedValue(0),
  });
  const service = new SecurityOverviewService(
    repo([{ id: 'c1', name: 'control', nodes: [] }]) as never,
    repo(null) as never,
    repo(0) as never,
    repo(0) as never,
    feed as never,
    { view: jest.fn().mockRejectedValue(new Error('down')) } as never,
    { listConcessions: jest.fn().mockResolvedValue([]) } as never,
    { getManifest: jest.fn().mockRejectedValue(new Error('offline')) } as never,
    { listNodes: jest.fn() } as never,
    { decrypt: jest.fn() } as never,
    { signIns: jest.fn().mockResolvedValue(NO_SIGN_INS) } as never,
  );

  beforeEach(() => {
    calls.length = 0;
  });

  it('re-reads the file before reading the clusters on a check', async () => {
    await service.overview(
      'u1',
      { infrastructure: true, access: false, canRevoke: false },
      true,
    );
    expect(calls).toEqual(['file (check)', 'cluster']);
  });

  it('reads nothing of the infrastructure for whoever only sees access', async () => {
    const o = await service.overview('u1', {
      infrastructure: false,
      access: true,
      canRevoke: false,
    });
    expect(calls).toEqual([]);
    expect(o.exposure).toBeUndefined();
    expect(o.nodeHygiene).toBeUndefined();
    expect(o.clusters).toBeUndefined();
    expect(o.access?.state).toBe('ok');
  });
});
