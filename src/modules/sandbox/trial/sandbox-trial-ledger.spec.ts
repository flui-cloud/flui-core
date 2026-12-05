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
