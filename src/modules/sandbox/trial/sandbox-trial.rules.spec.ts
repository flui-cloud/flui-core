import {
  SandboxTrialCohort,
  SandboxTrialState,
} from '../entities/sandbox-trial.entity';
import { loadTrialConfig, reminderDays } from '../sandbox.config';
import {
  DAY_MS,
  TrialChangeError,
  areaDeadline,
  cohortDays,
  dueReminder,
  endOfDay,
  endTrial,
  invitationStands,
  extendTrial,
  remindersAfter,
  startTrial,
  trialEmailKey,
  trialView,
} from './sandbox-trial.rules';

const NOW = new Date('2026-12-05T12:00:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * DAY_MS);

const trial = (over: Partial<Parameters<typeof trialView>[0]> = {}) => ({
  state: SandboxTrialState.ACTIVE,
  cohort: SandboxTrialCohort.STANDARD,
  days: 30,
  startedAt: days(-10),
  endsAt: days(20),
  endedAt: null,
  remindersSent: [] as number[],
  endNoticeAt: null,
  ...over,
});

const TIMES = { graceMs: 14 * DAY_MS, inviteMs: 14 * DAY_MS };

describe('trial configuration', () => {
  it('is on by default: 30 days, 90 for the first users, 14 of grace, reminders at 7 and 1', () => {
    const config = loadTrialConfig({});
    expect(config).toEqual({
      enabled: true,
      days: 30,
      earlyDays: 90,
      graceMs: 14 * DAY_MS,
      inviteMs: 14 * DAY_MS,
      retentionMs: 30 * DAY_MS,
      reminderDays: [7, 1],
      requestUrl: null,
      requestTokenHash: null,
    });
  });

  it('takes a request page only as an http address, and a request token only when it is long enough', () => {
    const config = loadTrialConfig({
      SANDBOX_TRIAL_REQUEST_URL: ' https://flui.cloud/try#space ',
      SANDBOX_TRIAL_REQUEST_TOKEN: 'x'.repeat(32),
    });
    expect(config.requestUrl).toBe('https://flui.cloud/try#space');
    expect(config.requestTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(
      loadTrialConfig({ SANDBOX_TRIAL_REQUEST_URL: 'flui.cloud' }).requestUrl,
    ).toBeNull();
    expect(
      loadTrialConfig({ SANDBOX_TRIAL_REQUEST_TOKEN: 'short' })
        .requestTokenHash,
    ).toBeNull();
  });

  it('turns off at zero days, leaving the short demo clocks', () => {
    expect(loadTrialConfig({ SANDBOX_TRIAL_DAYS: '0' }).enabled).toBe(false);
  });

  it('reads reminders in any order, once each, and none on request', () => {
    expect(reminderDays('1, 14,7,7,x,-2')).toEqual([14, 7, 1]);
    expect(reminderDays('none')).toEqual([]);
  });
});

describe('trialEmailKey', () => {
  it('lower-cases and drops a +tag, so one inbox is one trial', () => {
    expect(trialEmailKey(' Ada.Lovelace+demo@Example.COM ')).toBe(
      'ada.lovelace@example.com',
    );
  });

  it('keys nothing for a placeholder or a string that is not an address', () => {
    expect(trialEmailKey('oidc-123@flui.invalid')).toBeNull();
    expect(trialEmailKey('not an address')).toBeNull();
    expect(trialEmailKey(null)).toBeNull();
  });
});

describe('the length of a trial', () => {
  it('is the early length for the first users', () => {
    const config = { days: 30, earlyDays: 90 };
    expect(cohortDays(SandboxTrialCohort.STANDARD, config)).toBe(30);
    expect(cohortDays(SandboxTrialCohort.EARLY, config)).toBe(90);
  });

  it('starts at the first deploy and ends that many days later', () => {
    expect(startTrial({ days: 30 }, NOW)).toEqual({
      state: SandboxTrialState.ACTIVE,
      startedAt: NOW,
      endsAt: days(30),
    });
  });

  it('keeps the area for the grace after the end', () => {
    expect(areaDeadline(days(30), 14 * DAY_MS)).toEqual(days(44));
  });
});

describe('reminders', () => {
  it('sends nothing while more than a week is left', () => {
    expect(dueReminder(trial({ endsAt: days(8) }), NOW, [7, 1])).toBeNull();
  });

  it('sends the week reminder once inside the last week', () => {
    expect(dueReminder(trial({ endsAt: days(6) }), NOW, [7, 1])).toBe(7);
    expect(
      dueReminder(trial({ endsAt: days(6), remindersSent: [7] }), NOW, [7, 1]),
    ).toBeNull();
  });

  it('sends only the nearest when several are due at once, and settles the farther ones', () => {
    const late = trial({ endsAt: new Date(NOW.getTime() + 3_600_000) });
    expect(dueReminder(late, NOW, [7, 1])).toBe(1);
    expect(remindersAfter([], 1, [7, 1])).toEqual([7, 1]);
  });

  it('sends nothing for a trial that is not running', () => {
    expect(
      dueReminder(
        trial({ state: SandboxTrialState.ENDED, endsAt: days(1) }),
        NOW,
        [7, 1],
      ),
    ).toBeNull();
  });
});

describe('extendTrial', () => {
  it('adds days to the end of a running trial and starts the reminders over', () => {
    const next = extendTrial(trial({ remindersSent: [7] }), { days: 30 }, NOW);
    expect(next.endsAt).toEqual(days(50));
    expect(next.days).toBe(60);
    expect(next.remindersSent).toEqual([]);
  });

  it('counts from now for a trial that already ended, and makes it active again', () => {
    const next = extendTrial(
      trial({
        state: SandboxTrialState.ENDED,
        endsAt: days(-5),
        endedAt: days(-5),
        endNoticeAt: days(-5),
      }),
      { days: 10 },
      NOW,
    );
    expect(next.state).toBe(SandboxTrialState.ACTIVE);
    expect(next.endsAt).toEqual(days(10));
    expect(next.endedAt).toBeNull();
    expect(next.endNoticeAt).toBeNull();
  });

  it('moves the end to a date', () => {
    const next = extendTrial(trial(), { until: days(40) }, NOW);
    expect(next.endsAt).toEqual(days(40));
  });

  it('only lengthens a trial that has not started, since it has no end yet', () => {
    const waiting = trial({
      state: SandboxTrialState.WAITING,
      startedAt: null,
      endsAt: null,
    });
    expect(extendTrial(waiting, { days: 15 }, NOW).days).toBe(45);
    expect(() => extendTrial(waiting, { until: days(40) }, NOW)).toThrow(
      TrialChangeError,
    );
  });

  it('refuses an end in the past and an empty change', () => {
    expect(() => extendTrial(trial(), { until: days(-1) }, NOW)).toThrow(
      'The new end has to be in the future.',
    );
    expect(() => extendTrial(trial(), {}, NOW)).toThrow(TrialChangeError);
  });
});

describe('endTrial', () => {
  it('ends a running trial now', () => {
    expect(endTrial(trial(), NOW)).toEqual({
      state: SandboxTrialState.ENDED,
      endsAt: NOW,
      endedAt: NOW,
    });
  });

  it('keeps an end that already passed', () => {
    expect(endTrial(trial({ endsAt: days(-1) }), NOW).endsAt).toEqual(days(-1));
  });

  it('refuses to end a trial twice', () => {
    expect(() =>
      endTrial(trial({ state: SandboxTrialState.ENDED }), NOW),
    ).toThrow('This trial has already ended.');
  });
});

describe('invitationStands', () => {
  const invited = (over: object) => ({
    state: SandboxTrialState.INVITED,
    invitedAt: days(-13),
    ...over,
  });

  it('keeps a space until it expires, and for as long as its trial runs', () => {
    const stands = (over: object) =>
      invitationStands(invited(over), TIMES.inviteMs, NOW);
    expect(stands({})).toBe(true);
    expect(stands({ state: SandboxTrialState.WAITING })).toBe(true);
    expect(stands({ invitedAt: days(-14) })).toBe(false);
    expect(
      stands({ state: SandboxTrialState.ACTIVE, invitedAt: days(-29) }),
    ).toBe(true);
    expect(stands({ state: SandboxTrialState.ENDED })).toBe(false);
    expect(stands({ state: SandboxTrialState.WAITLISTED })).toBe(false);
    expect(stands({ invitedAt: null })).toBe(false);
  });
});

describe('trialView', () => {
  it('rounds the days left up', () => {
    const view = trialView(
      trial({ endsAt: new Date(days(2).getTime() + 1000) }),
      TIMES,
      NOW,
    );
    expect(view.daysLeft).toBe(3);
    expect(view.graceEndsAt).toBeNull();
  });

  it('shows the full length while waiting, and the grace once ended', () => {
    expect(
      trialView(
        trial({
          state: SandboxTrialState.WAITING,
          startedAt: null,
          endsAt: null,
        }),
        TIMES,
        NOW,
      ).daysLeft,
    ).toBe(30);
    const ended = trialView(
      trial({ state: SandboxTrialState.ENDED, endsAt: days(-1) }),
      TIMES,
      NOW,
    );
    expect(ended.daysLeft).toBe(0);
    expect(ended.graceEndsAt).toBe(days(13).toISOString());
  });
});

describe('endOfDay', () => {
  it('reads a bare date as the whole of that day', () => {
    expect(endOfDay('2027-03-31')?.toISOString()).toBe(
      '2027-03-31T23:59:59.999Z',
    );
    expect(endOfDay('2027-03-31T10:00:00Z')?.toISOString()).toBe(
      '2027-03-31T10:00:00.000Z',
    );
    expect(endOfDay(undefined)).toBeUndefined();
  });
});
