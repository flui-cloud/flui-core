import { InstanceQueue } from './instance-queue.service';

describe('asking for a pass', () => {
  it('makes one of all that ask for the same moment', async () => {
    const jobs = new Map<string, number>();
    const queue = new InstanceQueue({
      add: async (
        _n: string,
        _d: object,
        o: { jobId: string; delay: number },
      ) => void jobs.set(o.jobId, o.delay),
    } as never);
    await queue.in('i1', 10_000, 1_000_003);
    await queue.in('i1', 10_000, 1_009_999);
    expect([...jobs]).toEqual([['i1:101', 1]]);
    // One pass after the other, each asked for by the one before.
    await queue.in('i1', 10_000, 1_010_004);
    expect(jobs.get('i1:102')).toBe(9_996);
  });
});
