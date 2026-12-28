import {
  LIMIT_BOUNDS,
  QUEUE_PATIENCE_MS,
  RUN_REASON,
  RunFacts,
  mayStart,
  shownTrigger,
} from './operators.core';

const now = new Date('2026-12-27T10:00:00Z');
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

const facts = (over: Partial<RunFacts> = {}): RunFacts => ({
  kind: 'crash',
  resumed: false,
  queuedAt: ago(1),
  limits: {
    runsPerDay: 5,
    tokensPerDay: 1_000,
    triesPerProblem: 2,
    pauseMinutes: 30,
  },
  startedToday: 0,
  tokensToday: 0,
  triesToday: 0,
  refusedToday: false,
  lastOwnEnd: null,
  lastChangeEnd: null,
  changeOpen: false,
  stillThere: true,
  runningHere: false,
  runningOwn: false,
  ...over,
});

const skipped = (over: Partial<RunFacts>) => {
  const decision = mayStart(facts(over), now);
  return 'reason' in decision ? decision.reason : decision;
};
const WAITS = { go: false, wait: true };

describe('whether an Operator starts', () => {
  it('starts on a new problem', () => {
    expect(mayStart(facts(), now)).toEqual({ go: true });
  });

  it.each([
    ['the problem is over', { stillThere: false }, RUN_REASON.OVER],
    [
      'it waited for hours',
      { queuedAt: new Date(now.getTime() - QUEUE_PATIENCE_MS - 1) },
      RUN_REASON.WAITED_TOO_LONG,
    ],
    [
      'its runs of the day are used',
      { startedToday: 5 },
      RUN_REASON.DAILY_RUNS,
    ],
    [
      'its tokens of the day are used',
      { tokensToday: 1_000 },
      RUN_REASON.BUDGET,
    ],
    [
      'the problem came back after every try',
      { triesToday: 2 },
      RUN_REASON.GAVE_UP,
    ],
    ['somebody said no', { refusedToday: true }, RUN_REASON.REFUSED],
  ])('does not when %s', (_, over, reason) => {
    expect(skipped(over)).toBe(reason);
  });

  it.each([
    ['another one is at work on the application', { runningHere: true }],
    ['it is at work elsewhere', { runningOwn: true }],
    ['a change waits for an answer', { changeOpen: true }],
    ['the last change needs time to work', { lastChangeEnd: ago(29) }],
    ['it looked a moment ago', { lastOwnEnd: ago(29) }],
  ])('waits while %s', (_, over) => {
    expect(mayStart(facts(over), now)).toEqual(WAITS);
  });

  it('starts once the pause is over', () => {
    expect(
      mayStart(facts({ lastOwnEnd: ago(31), lastChangeEnd: ago(30) }), now),
    ).toEqual({ go: true });
  });

  it('answers its owner without a pause, and still within the limits of the day', () => {
    const asked = { kind: 'person' as const };
    expect(
      mayStart(
        facts({
          ...asked,
          lastOwnEnd: ago(1),
          triesToday: 9,
          refusedToday: true,
        }),
        now,
      ),
    ).toEqual({ go: true });
    expect(skipped({ ...asked, startedToday: 5 })).toBe(RUN_REASON.DAILY_RUNS);
    expect(skipped({ ...asked, tokensToday: 1_000 })).toBe(RUN_REASON.BUDGET);
    expect(mayStart(facts({ ...asked, changeOpen: true }), now)).toEqual(WAITS);
  });

  it('is taken up again whatever was counted meanwhile, its own first try included', () => {
    const over = { resumed: true, startedToday: 5, triesToday: 9 };
    expect(mayStart(facts(over), now)).toEqual({ go: true });
    expect(mayStart(facts({ ...over, runningHere: true }), now)).toMatchObject({
      wait: true,
    });
  });

  it('does not repeat what a crash wrote to somebody who may not read it', () => {
    const trigger = {
      kind: 'crash',
      title: 'DB_HOST is not set',
      detail: 'at /srv/app.js',
      severity: 'critical',
    } as const;
    expect(shownTrigger(trigger, true)).toEqual(trigger);
    expect(shownTrigger(trigger, false)).toEqual({
      ...trigger,
      title: 'It stopped working',
      detail: null,
    });
  });

  it('has usual limits inside its own bounds', () => {
    for (const { min, max, usual } of Object.values(LIMIT_BOUNDS)) {
      expect(usual).toBeGreaterThanOrEqual(min);
      expect(usual).toBeLessThanOrEqual(max);
    }
  });
});
