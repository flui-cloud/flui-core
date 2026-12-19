jest.mock('@kubernetes/client-node', () => ({}));

import { ClusterRebuildService } from './cluster-rebuild.service';

/**
 * After a platform restore the new API paused every policy of the old control
 * cluster at its first start, and the rebuild moved them onto the destination
 * still paused: the applications that came back were protected by nothing.
 */
describe('ClusterRebuildService, the policies a rebuild moves', () => {
  function make(policies: Record<string, unknown>[]) {
    const service = Object.create(
      ClusterRebuildService.prototype,
    ) as ClusterRebuildService;
    const updated: { where: unknown; patch: Record<string, unknown> }[] = [];
    (service as unknown as Record<string, unknown>).policyRepo = {
      find: jest.fn(async () => policies),
      update: jest.fn(
        async (where: unknown, patch: Record<string, unknown>) => {
          updated.push({ where, patch });
        },
      ),
    };
    const resume = (toId: string): Promise<string[]> =>
      (
        service as unknown as {
          resumePoliciesPausedForTheLoss(id: string): Promise<string[]>;
        }
      ).resumePoliciesPausedForTheLoss(toId);
    return { resume, updated };
  }

  it('resumes the ones the loss paused, with their next run', async () => {
    const h = make([
      {
        id: 'dc7f2d63-0000',
        engineClass: 'database',
        cronSchedule: '0 3 * * *',
        metadata: { pausedReason: 'cluster_gone', pausedAt: 'x' },
      },
    ]);

    await expect(h.resume('ctl-new')).resolves.toEqual([
      'database schedule dc7f2d63 resumed',
    ]);
    expect(h.updated[0].where).toEqual({ id: 'dc7f2d63-0000' });
    expect(h.updated[0].patch).toMatchObject({
      enabled: true,
      status: 'active',
      metadata: {},
    });
    expect(h.updated[0].patch.nextRunAt).toBeInstanceOf(Date);
  });

  it('leaves a pause a person chose, and active policies, alone', async () => {
    const h = make([
      { id: 'a', engineClass: 'database', metadata: { pausedReason: 'x' } },
      { id: 'b', engineClass: 'volume', metadata: {} },
    ]);

    await expect(h.resume('ctl-new')).resolves.toEqual([]);
    expect(h.updated).toHaveLength(0);
  });
});
