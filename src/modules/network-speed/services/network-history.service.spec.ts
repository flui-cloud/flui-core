jest.mock('@kubernetes/client-node', () => ({}));

import { NEVER, from } from 'rxjs';
import { slotOf, summarize } from '../utils/network-history.core';
import { NetworkHistoryService } from './network-history.service';

const line = (link: string, ms: number | null) => ({ link, at: 'now', ms });

function setup(measured = [line('a_b', 4), line('a_b', 6), line('a_b', null)]) {
  const kept: any[] = [];
  const samples = {
    existsBy: jest.fn(async ({ scope, at }: any) =>
      kept.some((k) => k.scope === scope && +k.at === +at),
    ),
    upsert: jest.fn(async (rows: any[]) => void kept.push(...rows)),
    delete: jest.fn(async () => undefined),
  };
  const probes = {
    begin: jest.fn(async () => []),
    outputs: jest.fn(async ({ scope }: any) =>
      scope === 'clusters' ? [from(measured)] : [],
    ),
  };
  const history = new NetworkHistoryService(
    samples as never,
    { find: async () => [{ id: 'one' }] } as never,
    probes as never,
  );
  return { history, kept, probes, samples };
}

describe('the measures of the last day', () => {
  it('keeps one line per link, and nothing where there is no link', async () => {
    const { history, kept } = setup();
    await history.sweep();
    expect(kept).toEqual([
      expect.objectContaining({
        scope: 'clusters',
        link: 'a_b',
        ms: 4,
        spread: 2,
        sent: 3,
        lost: 1,
      }),
    ]);
  });

  it('measures a quarter of an hour once', async () => {
    const { history, probes } = setup();
    await history.sweep();
    await history.sweep();
    const clusters = probes.begin.mock.calls.filter(
      ([run]: any) => run.scope === 'clusters',
    );
    expect(clusters).toHaveLength(1);
  });

  it('does not wait for ever for a reading that never ends', async () => {
    jest.useFakeTimers();
    const { history, probes, samples } = setup();
    probes.outputs.mockResolvedValue([NEVER as never]);
    const done = history.sweep();
    await jest.advanceTimersByTimeAsync(3 * 60_000);
    await done;
    jest.useRealTimers();
    expect(samples.delete).toHaveBeenCalled();
  });

  it('goes on with the others when one cannot be measured', async () => {
    const { history, probes, samples } = setup();
    probes.begin.mockRejectedValueOnce(new Error('unreachable'));
    await history.sweep();
    expect(probes.begin).toHaveBeenCalledTimes(2);
    expect(samples.delete).toHaveBeenCalled();
  });
});

describe('summarize', () => {
  it('says how many were lost when nothing answered', () => {
    expect(summarize([line('a_b', null), line('a_b', null)])).toEqual([
      { link: 'a_b', ms: null, spread: null, sent: 2, lost: 2 },
    ]);
  });
});

describe('slotOf', () => {
  it('is the start of the quarter of an hour', () => {
    expect(slotOf(Date.parse('2026-12-30T20:29:59Z')).toISOString()).toBe(
      '2026-12-30T20:15:00.000Z',
    );
  });
});
