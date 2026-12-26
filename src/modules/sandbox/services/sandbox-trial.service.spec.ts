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
import { SandboxTrialAppsService } from './sandbox-trial-apps.service';
import { matches } from '../testing/memory-repository';
import {
  SandboxTrialCohort,
  SandboxTrialEntity,
  SandboxTrialState,
} from '../entities/sandbox-trial.entity';
import { loadSandboxConfig } from '../sandbox.config';
import { DAY_MS } from '../trial/sandbox-trial.rules';
import { inviteCodeHash } from '../trial/sandbox-trial-invite-code';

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
    stopFails?: boolean;
  } = {},
) => {
  const calls: string[] = [];
  const deadlines: Array<{ id: string; at: Date }> = [];
  const changes: unknown[] = [];
  const links: string[] = [];
  const trials = {
    find: async ({ where }: { where?: never } = {}) =>
      rows.filter((r) => matches(r, where)),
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
    delete: async ({ id }: { id: string }) => {
      const at = rows.findIndex((r) => r.id === id);
      if (at >= 0) rows.splice(at, 1);
    },
    manager: {
      transaction: async <T>(
        work: (manager: { getRepository: () => unknown }) => Promise<T>,
      ) => work({ getRepository: () => trials }),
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
  const reserve = {
    findActiveForUser: async () => area,
    setDeadline: async (id: string, at: Date) => {
      deadlines.push({ id, at });
    },
  };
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
    new SandboxTrialAppsService(
      { find: async () => opts.apps ?? [] } as never,
      {
        stop: async (id: string) => {
          if (opts.stopFails) throw new Error('cluster unreachable');
          calls.push(`stop:${id}`);
          for (const app of opts.apps ?? []) {
            if (app.id === id) app.status = 'stopped';
          }
        },
        start: async (id: string) => {
          calls.push(`start:${id}`);
        },
      } as never,
      reserve as never,
    ),
    {
      revokeKeys: async (id: string) => {
        calls.push(`revoke:${id}`);
        return 1;
      },
    } as never,
    reserve as never,
    { forUser: async () => null } as never,
    {
      trialInvitation: async (i: {
        to: string;
        days: number;
        dashboardUrl: string;
      }) => {
        calls.push(`invite:${i.to}:${i.days}`);
        links.push(i.dashboardUrl);
        return opts.mailOk ?? true;
      },
      trialReminder: async (i: { to: string; daysLeft: number }) => {
        calls.push(`remind:${i.to}:${i.daysLeft}`);
        return opts.mailOk ?? true;
      },
      trialEnded: async (i: { to: string; keptUntil: Date | null }) => {
        calls.push(`ended:${i.to}:${i.keptUntil?.toISOString() ?? 'gone'}`);
        return opts.mailOk ?? true;
      },
    } as never,
    { origin: 'https://demo.example.com' } as never,
    loadSandboxConfig({ SANDBOX_ENABLED: 'true', ...(opts.env ?? {}) }),
  );
  return { service, rows, calls, deadlines, changes, links };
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

describe('SandboxTrialService invitation links', () => {
  const codeOf = (link: string) =>
    new URL(link).searchParams.get('invite') ?? '';

  it('mails a link to the demo carrying a code, and keeps only its hash', async () => {
    const { service, rows, links } = build([]);
    await service.invite({ email: 'work@example.com' }, null);
    expect(links[0]).toMatch(
      /^https:\/\/demo\.example\.com\/try\?invite=[A-Za-z0-9_-]{32}$/,
    );
    expect(rows[0].inviteCodeHash).toBe(inviteCodeHash(codeOf(links[0])));
  });

  it('replaces the code when the same address is invited again', async () => {
    const { service, rows, links } = build([]);
    await service.invite({ email: 'work@example.com' }, null);
    await service.invite({ email: 'work@example.com' }, null);
    expect(rows).toHaveLength(1);
    expect(codeOf(links[0])).not.toBe(codeOf(links[1]));
    expect(rows[0].inviteCodeHash).toBe(inviteCodeHash(codeOf(links[1])));
  });

  it('gives the trial to an account signed in with another address, in place of the one it was given', async () => {
    const own = trialRow({
      id: 'own',
      emailKey: 'me@github.example',
      email: 'me@github.example',
      userId: 'u-gh',
      state: SandboxTrialState.WAITING,
      startedAt: null,
      endsAt: null,
    });
    const { service, rows, links } = build([own]);
    await service.invite({ email: 'work@example.com' }, null);
    const result = await service.redeem('u-gh', codeOf(links[0]));
    expect(result).toEqual({ state: SandboxTrialState.WAITING, days: 30 });
    expect(rows.map((r) => r.id)).not.toContain('own');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      emailKey: 'work@example.com',
      userId: 'u-gh',
      state: SandboxTrialState.WAITING,
    });
  });

  it('answers the same to the account that already took it up', async () => {
    const { service, links } = build([]);
    await service.invite({ email: 'work@example.com' }, null);
    await service.redeem('u-1', codeOf(links[0]));
    await expect(service.redeem('u-1', codeOf(links[0]))).resolves.toEqual({
      state: SandboxTrialState.WAITING,
      days: 30,
    });
  });

  it('refuses a second account once the first took it up', async () => {
    const { service, links } = build([]);
    await service.invite({ email: 'work@example.com' }, null);
    await service.redeem('u-1', codeOf(links[0]));
    await expect(service.redeem('u-2', codeOf(links[0]))).rejects.toMatchObject(
      { response: { code: 'TRIAL_INVITATION_USED' } },
    );
  });

  it('refuses an invitation past its time', async () => {
    const { service, links } = build([]);
    await service.invite(
      { email: 'work@example.com' },
      null,
      new Date(Date.now() - 15 * DAY_MS),
    );
    await expect(service.redeem('u-1', codeOf(links[0]))).rejects.toMatchObject(
      { response: { code: 'TRIAL_INVITATION_EXPIRED' } },
    );
  });

  it('sends the link again without giving the invitation more time', async () => {
    const { service, rows } = build([]);
    const first = new Date(Date.now() - 5 * DAY_MS);
    await service.invite({ email: 'work@example.com' }, null, first);
    await service.invite({ email: 'work@example.com' }, null, new Date(), true);
    expect(rows[0].invitedAt).toEqual(first);
  });

  it('leaves the invitation unused when the account already has a trial running', async () => {
    const { service, rows, links } = build([
      trialRow({ id: 'running', userId: 'u-1' }),
    ]);
    await service.invite({ email: 'work@example.com' }, null);
    await expect(service.redeem('u-1', codeOf(links[0]))).rejects.toMatchObject(
      { response: { code: 'TRIAL_ALREADY_STARTED' } },
    );
    expect(
      rows.find((r) => r.emailKey === 'work@example.com')?.userId,
    ).toBeNull();
  });

  it('answers 404 for a code it does not know, or one that is not a code', async () => {
    const { service } = build([]);
    await expect(service.redeem('u-1', 'A'.repeat(32))).rejects.toMatchObject({
      response: { code: 'TRIAL_INVITATION_UNKNOWN' },
    });
    await expect(service.redeem('u-1', 'nope')).rejects.toMatchObject({
      response: { code: 'TRIAL_INVITATION_UNKNOWN' },
    });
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
    const { service, rows, calls } = build(
      [
        trialRow({
          state: SandboxTrialState.ENDED,
          endsAt: days(-3),
          endedAt: days(-3),
          stoppedAppIds: ['app-1', 'app-2'],
        }),
      ],
      {
        apps: [
          { id: 'app-1', status: 'stopped' },
          { id: 'app-2', status: 'stopped' },
        ],
      },
    );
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
    expect(calls.indexOf('revoke:u1')).toBeLessThan(calls.indexOf('stop:web'));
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

describe('SandboxTrialService suspension', () => {
  it('stops a guest at once and opens the trial again without losing its clock', async () => {
    const { service, rows, calls, changes } = build([trialRow()], {
      apps: [{ id: 'web', status: 'running' }],
    });
    const held = await service.suspend(TRIAL_ID, ' mining ', 'o', NOW);
    expect(held).toMatchObject({ state: 'active', suspendedReason: 'mining' });
    expect(calls).toEqual(['revoke:u1', 'stop:web']);

    const open = await service.resume(TRIAL_ID, 'o', NOW);
    expect(open).toMatchObject({ suspendedAt: null, suspendedReason: null });
    expect(calls).toContain('start:web');
    expect(rows[0].endsAt).toEqual(days(10));
    expect(changes).toMatchObject([{ kind: 'suspend' }, { kind: 'resume' }]);
  });

  it('stays suspended when the applications cannot be stopped yet', async () => {
    const { service, rows } = build([trialRow()], {
      apps: [{ id: 'web', status: 'running' }],
      stopFails: true,
    });
    await service.suspend(TRIAL_ID, 'mining', 'o', NOW);
    expect(rows[0].suspendedAt).toEqual(NOW);
    expect(rows[0].stoppedAppIds).toEqual([]);
  });

  it('starts nothing when a suspended trial is extended', async () => {
    const { service, calls } = build([
      trialRow({
        state: SandboxTrialState.ENDED,
        endsAt: days(-1),
        endedAt: days(-1),
        suspendedAt: days(-2),
        stoppedAppIds: ['web'],
      }),
    ]);
    await service.extend(TRIAL_ID, { days: 5 }, 'o', undefined, NOW);
    expect(calls).toEqual([]);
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

  it('never lets an end mail that fails hold the space longer', async () => {
    const { service, deadlines, rows } = build(
      [
        trialRow({
          state: SandboxTrialState.ENDED,
          endsAt: days(-1),
          endedAt: days(-1),
        }),
      ],
      { mailOk: false },
    );
    expect((await service.runPass(NOW)).noticed).toBe(0);
    expect(rows[0].endNoticeAt).toBeNull();
    expect(deadlines).toEqual([]);
  });

  it('gives the end mail up after three days', async () => {
    const { service, calls } = build([
      trialRow({
        state: SandboxTrialState.ENDED,
        endsAt: days(-4),
        endedAt: days(-4),
      }),
    ]);
    await service.runPass(NOW);
    expect(calls).toEqual([]);
  });

  it('says everything is being deleted when nothing is kept after the end', async () => {
    const { service, calls } = build([trialRow({ endsAt: days(-0.01) })], {
      env: { SANDBOX_TRIAL_GRACE_DAYS: '0' },
    });
    await service.runPass(NOW);
    expect(calls).toContain('ended:ada@example.com:gone');
  });

  it('asks again to stop what the end could not stop', async () => {
    const ended = trialRow({
      state: SandboxTrialState.ENDED,
      endsAt: days(-1),
      endedAt: days(-1),
      endNoticeAt: days(-1),
    });
    const { service, rows, calls } = build([ended], {
      apps: [{ id: 'web', status: 'running' }],
    });
    await service.runPass(NOW);
    expect(calls).toEqual(['stop:web']);
    expect(rows[0].stoppedAppIds).toEqual(['web']);
  });

  it('does nothing when trials are off', async () => {
    const { service, calls } = build([trialRow({ endsAt: days(-1) })], {
      env: { SANDBOX_TRIAL_DAYS: '0' },
    });
    expect(await service.runPass(NOW)).toEqual({
      reminded: 0,
      ended: 0,
      noticed: 0,
    });
    expect(calls).toEqual([]);
  });
});
