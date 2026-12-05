import type { TrialView } from './sandbox-client';
import { trialLine, trialNeedsNotice, trialNoticeDue } from './trial-notice';

const trial = (over: Partial<TrialView> = {}): TrialView => ({
  state: 'active',
  cohort: 'standard',
  days: 30,
  startedAt: '2026-11-15T10:00:00.000Z',
  endsAt: '2026-12-15T10:00:00.000Z',
  daysLeft: 10,
  graceEndsAt: null,
  ...over,
});

describe('trialLine', () => {
  it('says how long is left and until when', () => {
    expect(trialLine(trial())).toBe('Trial: 10 days left, until 2026-12-15.');
    expect(trialLine(trial({ daysLeft: 1 }))).toBe(
      'Trial: 1 day left, until 2026-12-15.',
    );
  });

  it('says when the clock starts before the first deploy', () => {
    expect(
      trialLine(trial({ state: 'waiting', startedAt: null, endsAt: null })),
    ).toBe('Trial: 30 days, counted from your first deploy.');
  });

  it('says what is left to do after the end', () => {
    expect(
      trialLine(
        trial({
          state: 'ended',
          daysLeft: 0,
          graceEndsAt: '2026-12-29T10:00:00.000Z',
        }),
      ),
    ).toContain('kept until 2026-12-29');
  });

  it('says nothing to someone without a trial', () => {
    expect(trialLine(null)).toBeNull();
  });
});

describe('when the CLI speaks up unasked', () => {
  it('only in the last week, or after the end', () => {
    expect(trialNeedsNotice(trial({ daysLeft: 8 }))).toBe(false);
    expect(trialNeedsNotice(trial({ daysLeft: 7 }))).toBe(true);
    expect(trialNeedsNotice(trial({ state: 'ended', daysLeft: 0 }))).toBe(true);
    expect(trialNeedsNotice(trial({ state: 'waiting' }))).toBe(false);
  });

  it('once a day at most', () => {
    const now = new Date('2026-12-08T09:00:00Z');
    expect(trialNoticeDue(null, now)).toBe(true);
    expect(trialNoticeDue('2026-12-08', now)).toBe(false);
    expect(trialNoticeDue('2026-12-07', now)).toBe(true);
  });
});
