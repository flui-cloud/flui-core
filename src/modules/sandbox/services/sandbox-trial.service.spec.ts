// The applications service this one stops and starts through pulls in ESM-only
// packages ts-jest cannot transform. The suite drives stubs, so none of them is
// ever constructed.
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { SandboxTrialService } from './sandbox-trial.service';
import {
  SandboxTrialCohort,
  SandboxTrialEntity,
  SandboxTrialState,
} from '../entities/sandbox-trial.entity';
import { loadSandboxConfig } from '../sandbox.config';
import { DAY_MS } from '../trial/sandbox-trial.rules';

const NOW = new Date('2026-12-05T12:00:00Z');
const TRIAL_ID = '11111111-1111-4111-8111-111111111111';
const days = (n: number) => new Date(NOW.getTime() + n * DAY_MS);

type Row = Partial<SandboxTrialEntity> & { id: string };

const trialRow = (over: Partial<Row> = {}): Row => ({
  id: TRIAL_ID,
  emailKey: 'ada@example.com',
  email: 'ada@example.com',
  userId: 'u1',
  cohort: SandboxTrialCohort.STANDARD,
  days: 30,
  state: SandboxTrialState.ACTIVE,
  startedAt: days(-20),
  endsAt: days(10),
  endedAt: null,
  remindersSent: [],
  endNoticeAt: null,
  stoppedAppIds: [],
  note: null,
  invitedAt: null,
  ...over,
});

const build = (
  rows: Row[],
  opts: {
    mailOk?: boolean;
    env?: Record<string, string>;
    area?: { id: string; expiresAt: Date } | null;
    apps?: Array<{ id: string; status: string }>;
  } = {},
) => {
  const calls: string[] = [];
  const deadlines: Array<{ id: string; at: Date }> = [];
  const changes: unknown[] = [];
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => {
      const value = (row as Record<string, unknown>)[k];
      if (v && typeof v === 'object' && '_type' in (v as object)) {
        const op = v as { _type: string; _value: Date };
        const at = (value as Date | null)?.getTime();
        if (op._type === 'moreThan')
          return at !== undefined && at > op._value.getTime();
        if (op._type === 'lessThanOrEqual')
          return at !== undefined && at <= op._value.getTime();
        if (op._type === 'isNull') return value === null || value === undefined;
      }
      return value === v;
    });
  const trials = {
    find: async ({ where }: { where?: Record<string, unknown> } = {}) =>
      where ? rows.filter((r) => matches(r, where)) : rows,
    findOne: async ({
      where,
    }: {
      where: Record<string, unknown> | Array<Record<string, unknown>>;
    }) => {
      const list = Array.isArray(where) ? where : [where];
      return rows.find((r) => list.some((w) => matches(r, w))) ?? null;
    },
    create: (row: Partial<Row>) => ({ id: `new-${rows.length}`, ...row }),
    save: async (row: Row) => {
      const at = rows.findIndex((r) => r.id === row.id);
      if (at >= 0) rows[at] = row;
      else rows.push(row);
      return row;
    },
  };
  const area =
    opts.area === undefined
      ? {
          id: 'area-1',
          expiresAt: days(24),
          namespace: 'p-ada',
          clusterId: 'c1',
        }
      : opts.area && { namespace: 'p-ada', clusterId: 'c1', ...opts.area };
  const service = new SandboxTrialService(
    trials as never,
    {
      create: (c: unknown) => c,
      save: async (c: unknown) => {
        changes.push(c);
        return c;
      },
      find: async () => [],
    } as never,
    { find: async () => [] } as never,
    {
      find: async () => [],
      findOne: async () => ({ email: 'ada@example.com', lastSeenAt: null }),
    } as never,
    { find: async () => opts.apps ?? [] } as never,
    {
      stop: async (id: string) => {
        calls.push(`stop:${id}`);
      },
      start: async (id: string) => {
        calls.push(`start:${id}`);
      },
    } as never,
    {
      findActiveForUser: async () => area,
      setDeadline: async (id: string, at: Date) => {
        deadlines.push({ id, at });
      },
    } as never,
    { forUser: async () => null } as never,
    {
      trialInvitation: async (i: { to: string; days: number }) => {
        calls.push(`invite:${i.to}:${i.days}`);
        return opts.mailOk ?? true;
      },
      trialReminder: async (i: { to: string; daysLeft: number }) => {
        calls.push(`remind:${i.to}:${i.daysLeft}`);
        return opts.mailOk ?? true;
      },
      trialEnded: async (i: { to: string; keptUntil: Date }) => {
        calls.push(`ended:${i.to}:${i.keptUntil.toISOString()}`);
        return opts.mailOk ?? true;
      },
    } as never,
    { origin: 'https://demo.example.com' } as never,
    loadSandboxConfig({ SANDBOX_ENABLED: 'true', ...(opts.env ?? {}) }),
  );
  return { service, rows, calls, deadlines, changes };
};

describe('SandboxTrialService.invite', () => {
  it('invites a new address as one of the first users, for the early length', async () => {
    const { service, rows, calls, changes } = build([]);
    const result = await service.invite(
      { email: 'Grace@Example.com', early: true, note: 'meetup' },
      'owner-1',
      NOW,
    );
    expect(rows[0]).toMatchObject({
      emailKey: 'grace@example.com',
      cohort: SandboxTrialCohort.EARLY,
      days: 90,
      state: SandboxTrialState.INVITED,
      invitedBy: 'owner-1',
    });
    expect(calls).toEqual(['invite:Grace@Example.com:90']);
    expect(result.mailed).toBe(true);
    expect(changes).toHaveLength(1);
  });

  it('turns a waiting guest into an early one without a second trial', async () => {
    const { service, rows } = build([
      trialRow({
        state: SandboxTrialState.WAITING,
        startedAt: null,
        endsAt: null,
      }),
    ]);
    await service.invite({ email: 'ada@example.com', early: true }, 'o', NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cohort: 'early', days: 90 });
  });

  it('refuses an address whose trial already started', async () => {
    const { service } = build([trialRow()]);
    await expect(
      service.invite({ email: 'ada@example.com' }, 'o', NOW),
    ).rejects.toMatchObject({ response: { code: 'TRIAL_EXISTS' } });
  });

  it('says so when the invitation could not be mailed', async () => {
    const { service } = build([], { mailOk: false });
    const result = await service.invite({ email: 'b@example.com' }, 'o', NOW);
    expect(result.mailed).toBe(false);
  });

  it('refuses when the installation runs the short demo clocks', async () => {
    const { service } = build([], { env: { SANDBOX_TRIAL_DAYS: '0' } });
    await expect(
      service.invite({ email: 'b@example.com' }, 'o', NOW),
    ).rejects.toMatchObject({ response: { code: 'TRIALS_OFF' } });
  });
});

describe('SandboxTrialService.extend and end', () => {
  it('extends a running trial and moves the area to the new end plus the grace', async () => {
    const { service, rows, deadlines, changes } = build([trialRow()]);
    const dto = await service.extend(
      'ADA@example.com',
      { days: 30 },
      'o',
      'asked',
      NOW,
    );
    expect(rows[0].endsAt).toEqual(days(40));
    expect(dto.daysLeft).toBe(40);
    expect(deadlines).toEqual([{ id: 'area-1', at: days(54) }]);
    expect(changes).toMatchObject([
      { kind: 'extend', previousDays: 30, newDays: 60, note: 'asked' },
    ]);
  });

  it('brings an ended trial back and starts the applications its end stopped', async () => {
    const { service, rows, calls } = build([
      trialRow({
        state: SandboxTrialState.ENDED,
        endsAt: days(-3),
        endedAt: days(-3),
        stoppedAppIds: ['app-1', 'app-2'],
      }),
    ]);
    await service.extend(TRIAL_ID, { days: 15 }, 'o', undefined, NOW);
    expect(rows[0].state).toBe(SandboxTrialState.ACTIVE);
    expect(rows[0].stoppedAppIds).toEqual([]);
    expect(calls).toEqual(['start:app-1', 'start:app-2']);
  });

  it('turns a rule refusal into a clear 400', async () => {
    const { service } = build([trialRow()]);
    await expect(
      service.extend(TRIAL_ID, { until: days(-1) }, 'o', undefined, NOW),
    ).rejects.toMatchObject({ response: { code: 'TRIAL_END_IN_PAST' } });
  });

  it('ends a trial now: running applications stopped, area kept for the grace, the person told', async () => {
    const { service, rows, calls, deadlines } = build([trialRow()], {
      apps: [
        { id: 'web', status: 'running' },
        { id: 'old', status: 'stopped' },
      ],
    });
    await service.end(TRIAL_ID, 'o', 'abuse', NOW);
    expect(rows[0]).toMatchObject({
      state: SandboxTrialState.ENDED,
      endsAt: NOW,
      stoppedAppIds: ['web'],
      endNoticeAt: NOW,
    });
    expect(calls).toContain('stop:web');
    expect(calls).not.toContain('stop:old');
    expect(deadlines[0]).toEqual({ id: 'area-1', at: days(14) });
  });

  it('answers 404 for a trial it cannot find', async () => {
    const { service } = build([]);
    await expect(service.end('nobody@example.com', 'o')).rejects.toThrow(
      'No trial for "nobody@example.com"',
    );
  });
});

describe('SandboxTrialService.runPass', () => {
  it('mails the week reminder once, then the day one', async () => {
    const week = build([trialRow({ endsAt: days(6) })]);
    expect((await week.service.runPass(NOW)).reminded).toBe(1);
    expect(week.calls).toEqual(['remind:ada@example.com:6']);
    expect(week.rows[0].remindersSent).toEqual([7]);
    expect((await week.service.runPass(NOW)).reminded).toBe(0);

    const day = build([trialRow({ endsAt: days(0.5), remindersSent: [7] })]);
    await day.service.runPass(NOW);
    expect(day.calls).toEqual(['remind:ada@example.com:1']);
  });

  it('keeps trying a reminder the mail could not deliver', async () => {
    const { service, rows } = build([trialRow({ endsAt: days(6) })], {
      mailOk: false,
    });
    await service.runPass(NOW);
    expect(rows[0].remindersSent).toEqual([]);
  });

  it('ends a trial past its end, stops its applications and tells the person', async () => {
    const { service, rows, calls } = build(
      [trialRow({ endsAt: days(-0.01) })],
      { apps: [{ id: 'web', status: 'running' }] },
    );
    const done = await service.runPass(NOW);
    expect(done).toMatchObject({ ended: 1, noticed: 1 });
    expect(rows[0].state).toBe(SandboxTrialState.ENDED);
    expect(calls).toContain('stop:web');
    expect(calls.some((c) => c.startsWith('ended:ada@example.com'))).toBe(true);
  });

  it('keeps the area a day longer while the end cannot be mailed', async () => {
    const { service, deadlines, rows } = build(
      [
        trialRow({
          state: SandboxTrialState.ENDED,
          endsAt: days(-14),
          endedAt: days(-14),
        }),
      ],
      { mailOk: false, area: { id: 'area-1', expiresAt: days(0.1) } },
    );
    const done = await service.runPass(NOW);
    expect(done.postponed).toBe(1);
    expect(rows[0].endNoticeAt).toBeNull();
    expect(deadlines).toEqual([{ id: 'area-1', at: days(1) }]);
  });

  it('gives at least a day after a late end mail before the area goes', async () => {
    const { deadlines, service } = build(
      [
        trialRow({
          state: SandboxTrialState.ENDED,
          endsAt: days(-14),
          endedAt: days(-14),
        }),
      ],
      { area: { id: 'area-1', expiresAt: days(0.1) } },
    );
    await service.runPass(NOW);
    expect(deadlines).toEqual([{ id: 'area-1', at: days(1) }]);
  });

  it('does not wait for a person nobody can mail', async () => {
    const { service, deadlines } = build(
      [
        trialRow({
          state: SandboxTrialState.ENDED,
          email: 'oidc-1@flui.invalid',
          endsAt: days(-14),
        }),
      ],
      { mailOk: false },
    );
    const service2 = service as unknown as {
      users: { findOne: () => Promise<unknown> };
    };
    service2.users.findOne = async () => ({ email: 'oidc-1@flui.invalid' });
    const done = await service.runPass(NOW);
    expect(done.postponed).toBe(0);
    expect(deadlines).toEqual([]);
  });

  it('does nothing when trials are off', async () => {
    const { service, calls } = build([trialRow({ endsAt: days(-1) })], {
      env: { SANDBOX_TRIAL_DAYS: '0' },
    });
    expect(await service.runPass(NOW)).toEqual({
      reminded: 0,
      ended: 0,
      noticed: 0,
      postponed: 0,
    });
    expect(calls).toEqual([]);
  });
});
