import {
  SandboxTrialCohort,
  SandboxTrialEntity,
  SandboxTrialState,
} from '../entities/sandbox-trial.entity';
import { loadSandboxConfig } from '../sandbox.config';
import { SandboxTrialLedger } from './sandbox-trial-ledger';
import { DAY_MS } from './sandbox-trial.rules';

type Row = Partial<SandboxTrialEntity> & { id: string };

const fakeRepo = (rows: Row[]) => {
  let seq = 0;
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(
      ([k, v]) => (row as Record<string, unknown>)[k] === v,
    );
  return {
    rows,
    findOne: async ({ where }: { where: Record<string, unknown> }) =>
      rows.find((r) => matches(r, where)) ?? null,
    save: async (row: Row) => {
      const at = rows.findIndex((r) => r.id === row.id);
      if (at >= 0) rows[at] = row;
      else rows.push(row);
      return row;
    },
    delete: async (where: Record<string, unknown>) => {
      for (const row of rows.filter((r) => matches(r, where))) {
        rows.splice(rows.indexOf(row), 1);
      }
    },
    update: async (where: Record<string, unknown>, set: Partial<Row>) => {
      for (const row of rows.filter((r) => matches(r, where))) {
        Object.assign(row, set);
      }
    },
    createQueryBuilder: () => {
      let values: Partial<Row> = {};
      const qb = {
        insert: () => qb,
        into: () => qb,
        values: (v: Partial<Row>) => {
          values = v;
          return qb;
        },
        orIgnore: () => qb,
        execute: async () => {
          const clash = rows.some(
            (r) =>
              (values.userId && r.userId === values.userId) ||
              (values.emailKey && r.emailKey === values.emailKey),
          );
          if (!clash) rows.push({ id: `t${++seq}`, ...values } as Row);
        },
      };
      return qb;
    },
  };
};

const build = (rows: Row[] = [], env: Record<string, string> = {}) => {
  const repo = fakeRepo(rows);
  const ledger = new SandboxTrialLedger(
    repo as never,
    loadSandboxConfig({ SANDBOX_ENABLED: 'true', ...env }),
  );
  return { ledger, repo };
};

describe('SandboxTrialLedger.ensureFor', () => {
  it('gives a new guest a standard trial that waits for the first deploy', async () => {
    const { ledger, repo } = build();
    const trial = await ledger.ensureFor('u1', 'Ada+x@Example.com');
    expect(trial).toMatchObject({
      userId: 'u1',
      emailKey: 'ada@example.com',
      cohort: SandboxTrialCohort.STANDARD,
      days: 30,
      state: SandboxTrialState.WAITING,
    });
    expect(repo.rows).toHaveLength(1);
  });

  it('hands an invitation to the person who signs in with that address', async () => {
    const { ledger, repo } = build([
      {
        id: 'inv',
        emailKey: 'ada@example.com',
        userId: null,
        cohort: SandboxTrialCohort.EARLY,
        days: 90,
        state: SandboxTrialState.INVITED,
      },
    ]);
    const trial = await ledger.ensureFor('u1', 'ADA@example.com');
    expect(trial).toMatchObject({
      id: 'inv',
      userId: 'u1',
      days: 90,
      state: SandboxTrialState.WAITING,
    });
    expect(repo.rows).toHaveLength(1);
  });

  it('gives the same person signing in another way the trial they have, not a second one', async () => {
    const started = new Date('2026-11-01T00:00:00Z');
    const { ledger, repo } = build([
      {
        id: 'mine',
        emailKey: 'ada@example.com',
        userId: 'github-account',
        state: SandboxTrialState.ACTIVE,
        startedAt: started,
      },
    ]);
    const trial = await ledger.ensureFor('google-account', 'ada@example.com');
    expect(trial?.id).toBe('mine');
    expect(trial?.startedAt).toBe(started);
    expect(repo.rows).toHaveLength(1);
  });

  it('keys a guest without a real address by account only', async () => {
    const { ledger } = build();
    const trial = await ledger.ensureFor('u1', 'oidc-1@flui.invalid');
    expect(trial).toMatchObject({ userId: 'u1', emailKey: null, email: null });
  });

  it('hands the invitation to a guest whose address arrived after sign-in', async () => {
    const { ledger, repo } = build([
      {
        id: 'inv',
        emailKey: 'ada@example.com',
        email: 'ada@example.com',
        userId: null,
        cohort: SandboxTrialCohort.EARLY,
        days: 90,
        state: SandboxTrialState.INVITED,
      },
    ]);
    const atSignIn = await ledger.ensureFor('u1', 'oidc-1@flui.invalid');
    expect(atSignIn).toMatchObject({ emailKey: null, days: 30 });
    expect(repo.rows).toHaveLength(2);

    const later = await ledger.ensureFor('u1', 'ada@example.com');
    expect(later).toMatchObject({
      id: 'inv',
      userId: 'u1',
      cohort: SandboxTrialCohort.EARLY,
      days: 90,
      state: SandboxTrialState.WAITING,
    });
    expect(repo.rows).toHaveLength(1);
  });

  it('gives a trial made without an address that address once it is known', async () => {
    const { ledger, repo } = build();
    await ledger.ensureFor('u1', 'oidc-1@flui.invalid');
    const later = await ledger.ensureFor('u1', 'Ada@example.com');
    expect(later).toMatchObject({
      userId: 'u1',
      emailKey: 'ada@example.com',
      email: 'Ada@example.com',
      days: 30,
    });
    expect(repo.rows).toHaveLength(1);
  });

  it('keeps a started trial made without an address, and leaves the invitation alone', async () => {
    const started = new Date('2026-12-01T00:00:00Z');
    const { ledger, repo } = build([
      {
        id: 'mine',
        emailKey: null,
        userId: 'u1',
        state: SandboxTrialState.ACTIVE,
        startedAt: started,
      },
      {
        id: 'inv',
        emailKey: 'ada@example.com',
        userId: null,
        state: SandboxTrialState.INVITED,
      },
    ]);
    const trial = await ledger.ensureFor('u1', 'ada@example.com');
    expect(trial?.id).toBe('mine');
    expect(repo.rows.find((r) => r.id === 'inv')?.userId).toBeNull();
  });

  it('makes nothing when the installation runs the short demo clocks', async () => {
    const { ledger, repo } = build([], { SANDBOX_TRIAL_DAYS: '0' });
    expect(await ledger.ensureFor('u1', 'ada@example.com')).toBeNull();
    expect(repo.rows).toHaveLength(0);
  });
});

describe('SandboxTrialLedger.start', () => {
  const NOW = new Date('2026-12-05T12:00:00Z');

  it('fixes the end at the first deploy, and never moves it at the next', async () => {
    const { ledger } = build();
    const trial = (await ledger.ensureFor('u1', 'ada@example.com'))!;
    await ledger.start(trial, NOW);
    expect(trial.endsAt).toEqual(new Date(NOW.getTime() + 30 * DAY_MS));
    await ledger.start(trial, new Date(NOW.getTime() + 5 * DAY_MS));
    expect(trial.endsAt).toEqual(new Date(NOW.getTime() + 30 * DAY_MS));
  });

  it('puts the area’s deadline at the end plus the grace', async () => {
    const { ledger } = build();
    const trial = (await ledger.ensureFor('u1', 'ada@example.com'))!;
    expect(ledger.areaDeadlineFor(trial, NOW)).toEqual(
      new Date(NOW.getTime() + 44 * DAY_MS),
    );
  });
});

describe('SandboxTrialLedger.sessionView', () => {
  it('shows a guest the trial they would get before they have one', async () => {
    const { ledger } = build();
    expect(await ledger.sessionView('nobody')).toMatchObject({
      state: SandboxTrialState.WAITING,
      daysLeft: 30,
      endsAt: null,
    });
  });

  it('shows a guest the invitation once their address is known', async () => {
    const { ledger } = build([
      {
        id: 'mine',
        emailKey: null,
        userId: 'u1',
        days: 30,
        cohort: SandboxTrialCohort.STANDARD,
        state: SandboxTrialState.WAITING,
        startedAt: null,
        endsAt: null,
        endedAt: null,
        remindersSent: [],
        endNoticeAt: null,
      },
      {
        id: 'inv',
        emailKey: 'ada@example.com',
        userId: null,
        days: 90,
        cohort: SandboxTrialCohort.EARLY,
        state: SandboxTrialState.INVITED,
        startedAt: null,
        endsAt: null,
        endedAt: null,
        remindersSent: [],
        endNoticeAt: null,
      },
    ]);
    expect(await ledger.sessionView('u1', 'ada@example.com')).toMatchObject({
      cohort: SandboxTrialCohort.EARLY,
      daysLeft: 90,
    });
  });

  it('shows nothing when trials are off', async () => {
    const { ledger } = build([], { SANDBOX_TRIAL_DAYS: '0' });
    expect(await ledger.sessionView('u1')).toBeNull();
  });
});

describe('SandboxTrialLedger.detachUser', () => {
  it('keeps the trial when the account goes', async () => {
    const { ledger, repo } = build([
      { id: 't', userId: 'u1', emailKey: 'ada@example.com' },
    ]);
    await ledger.detachUser('u1');
    expect(repo.rows[0]).toMatchObject({
      userId: null,
      emailKey: 'ada@example.com',
    });
  });
});
