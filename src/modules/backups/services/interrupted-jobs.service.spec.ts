import {
  INTERRUPTED_MESSAGE,
  InterruptedJobsService,
} from './interrupted-jobs.service';

describe('jobs left unfinished by a cluster no longer here', () => {
  it('marks them interrupted, keyed on clusters that are gone, and counts them', async () => {
    const query = jest.fn(async () => [[], 2]);
    const service = new InterruptedJobsService({ query } as any);
    await expect(service.closeJobsOfGoneClusters()).resolves.toBe(2);
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('NOT EXISTS');
    expect(sql).toContain('"deletedAt" IS NULL');
    expect(params).toEqual([
      'cancelled',
      INTERRUPTED_MESSAGE,
      ['pending', 'running', 'uploading', 'replicating'],
    ]);
  });

  it('never stops the API from starting', async () => {
    const service = new InterruptedJobsService({
      query: async () => {
        throw new Error('database not ready');
      },
    } as any);
    await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
  });
});
