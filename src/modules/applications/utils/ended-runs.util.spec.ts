import { endedRunsOf, failuresInARow } from './ended-runs.util';

const job = (
  name: string,
  hour: number,
  status: Record<string, unknown>,
): Record<string, any> => ({
  metadata: { name, labels: { 'flui.cloud/scheduled-job': 'nightly' } },
  status: { startTime: `2026-12-27T0${hour}:00:00Z`, ...status },
});
const holds = (type: string) => ({ conditions: [{ type, status: 'True' }] });

describe('scheduled runs that have ended', () => {
  it('does not count an attempt that will be tried again, nor a run still going', () => {
    expect(
      endedRunsOf([
        job('retrying', 1, { failed: 1, active: 1 }),
        job('running', 2, { active: 1 }),
      ]),
    ).toEqual([]);
  });

  it('counts the failures since the last run that worked', () => {
    const runs = endedRunsOf([
      job('a', 1, holds('Failed')),
      job('b', 2, holds('Complete')),
      job('d', 4, holds('Failed')),
      job('c', 3, holds('Failed')),
    ]);
    expect(runs.map((r) => r.jobName)).toEqual(['d', 'c', 'b', 'a']);
    expect(failuresInARow(runs)).toBe(2);
  });
});
