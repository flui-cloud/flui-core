import { advanceRound, roundOutcome, roundProgress } from './reboot-round.core';

const node = (
  name: string,
  over: Partial<{
    marked: boolean;
    schedulable: boolean;
    rebootRequired: boolean;
  }> = {},
) => ({
  name,
  marked: false,
  schedulable: true,
  rebootRequired: false,
  ...over,
});

describe('a round of reboots, node by node', () => {
  it('follows each node from waiting to done', () => {
    let round = advanceRound(
      null,
      [node('a', { marked: true, rebootRequired: true }), node('b')],
      true,
    );
    expect(round.nodes).toEqual({ a: 'waiting' });
    round = advanceRound(
      round,
      [node('a', { marked: true, schedulable: false, rebootRequired: true })],
      true,
    );
    expect(round.nodes.a).toBe('rebooting');
    expect(roundOutcome(round)).toBe('running');
    round = advanceRound(round, [node('a')], true);
    expect(round.nodes.a).toBe('done');
    expect(roundOutcome(round)).toBe('completed');
    expect(roundProgress(round)).toBe(100);
  });

  it('says which nodes the window closed on', () => {
    let round = advanceRound(
      null,
      [node('a', { marked: true }), node('b', { marked: true })],
      true,
    );
    round = advanceRound(
      round,
      [node('a'), node('b', { marked: true })],
      false,
    );
    expect(round.nodes).toEqual({ a: 'done', b: 'stopped' });
    expect(roundOutcome(round)).toBe('stopped');
    expect(roundProgress(round)).toBe(50);
  });

  it('calls a node unmarked while it still waits stopped, not done', () => {
    let round = advanceRound(
      null,
      [node('a', { marked: true, rebootRequired: true })],
      true,
    );
    round = advanceRound(round, [node('a', { rebootRequired: true })], true);
    expect(round.nodes.a).toBe('stopped');
  });
});
