jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { StackInstanceState as S } from '../../core/stack-instance-state.core';
import { chosenDataClause } from '../../dto/stack-real-data.dto';
import {
  ExecutorWorld,
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../../testing/executor-world';
import type { InstanceData } from '../instance-data.core';
import { DataChoice, realDataView } from './real-data.core';
import { codedWords } from '../../testing/copy-note-words';

const USER = { userId: REQUESTER } as never;
const NEW: DataChoice = {
  component: 'postgres',
  use: 'copy',
  from: 'backup',
  fresh: true,
};
const EMPTY: DataChoice = { component: 'umami-db', use: 'empty' };

let w: ExecutorWorld;
const idOf = (name: string) =>
  w.tables.apps.find((a) => a.componentName === name).id;
const did = () => w.cluster.happened;
const count = (what: string) => did().filter((d) => d.startsWith(what)).length;
const data = () => (w.instance as unknown as { data: InstanceData }).data;
const jobs = () => w.protection.jobs;
const foresee = (databases = [NEW, EMPTY]) =>
  w.service
    .foreseeFromOriginal(USER, w.instance.projectId, INSTANCE, { databases })
    .then((r) => r.foreseen);
const ask = (databases = [NEW, EMPTY]) =>
  w.service.recreateFromOriginal(USER, w.instance.projectId, INSTANCE, {
    confirm: 'Shop',
    withoutAnonymization: true,
    databases,
  });
const why = async (asked: Promise<unknown>): Promise<string> => {
  const e = await asked.then(
    () => null,
    (error) => error,
  );
  return JSON.stringify(e?.response ?? e?.message ?? null);
};
const pass = async (times: number) => {
  for (let i = 0; i < times; i++) {
    await w.executor.advance(INSTANCE);
    w.settleReleases();
  }
};

const begin = async () => {
  w = await executorWorld();
  const source = idOf('postgres');
  w.protection.policies[0].scopeSelector.applicationIds.push(source);
  w.protection.gives = {
    engine: 'postgres-dump',
    engineClass: 'database',
    engineRef: 'taken',
    engineVersion: '17.6',
    sizeBytes: '5000',
    manifestSummary: {
      applicationId: source,
      identities: { user: 'postgres-q1w2e3', database: 'postgres-q1w2e3' },
      contents: { database: 'postgres-q1w2e3', tables: 12, bytes: 1024 ** 2 },
    },
    metadata: {},
    locations: [{ destinationId: 'store', state: 'available' }],
  };
  w.cluster.original.says = w.cluster.original.says.replace(
    'DATABASE=shop',
    'DATABASE=postgres-q1w2e3',
  );
};
beforeEach(begin);

describe('a new backup, before it is asked for', () => {
  it('is said to be taken first and to stay, and is not there yet', async () => {
    const seen = await foresee();
    expect(seen.refused).toEqual([]);
    expect(seen.choices[0]).toMatchObject({ from: 'backup', fresh: true });
    expect(seen.choices[0].artifactId).toBeUndefined();
    expect(seen.databases[0]).toMatchObject({
      name: 'postgres',
      bytes: 300 * 1024 ** 2,
      backup: null,
    });
    const notes = codedWords(seen.noted).join('\n');
    expect(notes).toMatch(/"postgres": a new backup of it is taken first/);
    expect(notes).toContain('stays among those of the original');
    expect(notes).not.toContain('is read in one go');
    expect(jobs()).toEqual([]);
  });

  it.each([
    ['nothing backs it up', () => (w.protection.policies.length = 0)],
    ['its backups are off', () => (w.protection.policies[0].enabled = false)],
    [
      'its backups are paused',
      () => (w.protection.policies[0].status = 'paused'),
    ],
    [
      'only another database is backed up',
      () =>
        (w.protection.policies[0].scopeSelector.applicationIds = ['another']),
    ],
  ])('is refused, with what to do, when %s', async (_when, change) => {
    change();
    const [{ component, reason }] = (await foresee()).refused;
    expect(component).toBe('postgres');
    expect(reason).toContain('flui backup enable database');
    expect(await why(ask())).toContain('flui backup enable database');
  });

  /** Seen with nothing of a backup asked for. */
  const known = async () => {
    const { choices, refused } = await foresee([
      { component: 'postgres', use: 'copy' },
      EMPTY,
    ]);
    expect(refused).toEqual([]);
    return choices[0].newBackup;
  };

  it('is known to be possible before anybody asks for one', async () => {
    expect(await known()).toEqual({ possible: true });
  });

  it.each([
    ['not_protected', () => (w.protection.policies.length = 0)],
    ['not_protected', () => (w.protection.policies[0].enabled = false)],
    ['no_destination', () => (w.protection.policies[0].destinations = [])],
    [
      'no_destination',
      () => (w.protection.policies[0].destinations[0].role = 'replica'),
    ],
    ['not_allowed', () => w.access.refuses.add('app:write postgres')],
  ])('is known to be %s before anybody asks for one', async (code, change) => {
    change();
    const said = await known();
    expect(said).toEqual({
      possible: false,
      code,
      reason: expect.any(String),
    });
    if (code !== 'not_allowed') {
      expect((await foresee()).refused[0].reason).toBe(said.reason);
    }
  });

  it('leaves nothing of what was offered in what is written down', async () => {
    await w.drive();
    await ask([{ component: 'postgres', use: 'copy' }, EMPTY]);
    expect(w.instance.realData.databases).toEqual([
      { component: 'postgres', use: 'copy' },
      EMPTY,
    ]);
  });

  it('is refused while the original does not run', async () => {
    w.cluster.original.down.add(idOf('postgres'));
    expect((await foresee()).refused).toHaveLength(1);
  });

  it('is taken only for who may change the original', async () => {
    w.access.refuses.add('app:write postgres');
    expect(await why(foresee())).toContain('Not allowed');
    expect(await why(ask())).toContain('Not allowed');
    const other = await foresee([{ component: 'postgres', use: 'copy' }]);
    expect(other.refused).toEqual([]);
  });

  it.each([
    [{ artifactId: '0b0c0d0e-0000-4000-8000-000000000001' }, 'not both'],
    [{ at: '2026-12-20T10:00:00Z' }, 'not both'],
    [{ from: 'live' }, 'Say `from: backup`'],
    [{ from: undefined }, 'Say `from: backup`'],
  ])('is refused together with %j', async (more, reason) => {
    const asked = { ...NEW, ...more } as DataChoice;
    expect(await why(foresee([asked, EMPTY]))).toContain(reason);
  });

  it('is named to whoever approves it', () => {
    expect(chosenDataClause({ databases: [NEW, EMPTY] })).toBe(
      'copying the data of "postgres" from a new backup of it, with "umami-db" empty',
    );
  });
});

describe('a copy with the data of a new backup', () => {
  it('stays as it was until the backup is there, and then has what is in it', async () => {
    await w.drive();
    await ask();
    w.protection.becomes = 'running';
    did().length = 0;
    await pass(6);
    expect(jobs()).toHaveLength(1);
    expect(jobs()[0]).toMatchObject({
      userId: 'owner',
      triggerContext: { applicationId: idOf('postgres') },
    });
    expect([count('drop'), count('stop'), count('copy')]).toEqual([0, 0, 0]);
    w.protection.becomes = 'completed';
    expect(await w.drive()).toBe(S.READY);
    expect(count('copy')).toBe(1);
    expect(jobs()).toHaveLength(1);
    expect(data().runs.find((r) => r.kind === 'copy').backup).toMatchObject({
      artifactId: 'taken-1',
      destinationId: 'store',
    });
    const view = realDataView(w.instance.realData, data(), () => 'postgres');
    expect(view.choices[0]).toMatchObject({
      fresh: true,
      artifactId: 'taken-1',
      takenAt: expect.any(String),
    });
  });

  /** The files of a server are saved without counting what is in them. */
  it('is measured from the original when it does not say what it holds', async () => {
    await w.drive();
    delete w.protection.gives.manifestSummary.contents;
    await ask();
    expect(await w.drive()).toBe(S.READY);
    expect(count('copy')).toBe(1);
  });

  it.each([
    ['its size', () => delete w.protection.gives.manifestSummary.contents],
    [
      'its version',
      () => {
        for (const app of w.tables.apps) {
          if (app.id !== idOf('postgres')) continue;
          app.labels = { ...app.labels, 'flui.cloud/db-engine': 'postgres' };
          app.imageRef = 'registry.test/team/data:latest';
        }
      },
    ],
  ])(
    'asks the original for %s once: it may stop answering while the old data goes',
    async (_what, change) => {
      await w.drive();
      change();
      await ask();
      for (let i = 0; i < 40 && !data().said?.of.postgres; i++) await pass(1);
      expect(data().said).toEqual({
        generation: w.instance.realData.generation,
        of: { postgres: { bytes: 300 * 1024 ** 2, major: '17' } },
      });
      const { says } = w.cluster.original;
      w.cluster.original.says = says
        .replace(/BYTES=\d+/, 'BYTES=99999999999999')
        .replace('=17', '=18');
      expect(w.cluster.original.says).not.toBe(says);
      expect(await w.drive()).toBe(S.READY);
    },
  );

  it('takes nothing away when by then it does not say, nor does the original', async () => {
    await w.drive();
    delete w.protection.gives.manifestSummary.contents;
    await ask();
    did().length = 0;
    w.protection.becomes = 'running';
    for (let i = 0; i < 10 && !jobs().length; i++) await pass(1);
    w.cluster.original.down.add(idOf('postgres'));
    w.protection.becomes = 'completed';
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('can no longer be told');
    expect(count('drop')).toBe(0);
  });

  /** Asked for on data it has already, until it is over; what stops Flui on the way does not stop it. */
  const askedAgain = async (dieAt?: number) => {
    await begin();
    await w.drive();
    await ask();
    did().length = 0;
    const before = w.life.calls;
    w.life.dieAt = dieAt ?? 0;
    for (let i = 0; i < 40; i++) {
      try {
        return { state: await w.drive(), before };
      } catch {
        w.revive();
      }
    }
    return { state: null, before };
  };

  it('is taken once, whenever Flui stops', async () => {
    const { before, state } = await askedAgain();
    expect(state).toBe(S.READY);
    const total = w.life.calls;
    const happened = [...did()];
    expect(total - before).toBeGreaterThan(20);
    for (let dieAt = before + 1; dieAt <= total; dieAt++) {
      const { state } = await askedAgain(dieAt);
      expect([dieAt, state, jobs().length]).toEqual([dieAt, S.READY, 1]);
      const { backup } = data().runs.find((r) => r.kind === 'copy');
      expect(backup.artifactId).toBe('taken-1');
    }
    expect(happened.filter((d) => d.startsWith('copy'))).toHaveLength(1);
  });

  it('is found again when Flui stopped right after it was started', async () => {
    await w.drive();
    await ask();
    const all = jobs();
    const push = all.push.bind(all);
    all.push = (...started) => {
      push(...started);
      all.push = push;
      throw new Error('Flui stopped');
    };
    expect(await w.drive()).toBe(S.READY);
    expect(all).toHaveLength(1);
  });

  it.each(['failed', 'cancelled'])(
    'loses nothing when the backup is %s, and takes another when it is tried again',
    async (status) => {
      await w.drive();
      await ask();
      did().length = 0;
      w.protection.becomes = status;
      expect(await w.drive()).toBe(S.FAILED);
      expect(w.instance.lastError).toMatch(
        /"postgres": The new backup of the original could not be taken\. Look at its backups to see why.* None of its data was touched/,
      );
      expect(count('drop')).toBe(0);
      w.protection.becomes = 'completed';
      await ask();
      expect(await w.drive()).toBe(S.READY);
      expect(jobs()).toHaveLength(2);
      expect(data().runs.find((r) => r.kind === 'copy').backup.artifactId).toBe(
        'taken-2',
      );
    },
  );

  it('takes another for one that never ran, when it is tried again', async () => {
    const now = jest
      .spyOn(Date.prototype, 'toISOString')
      .mockReturnValue(new Date().toISOString());
    Object.assign(w.instance, {
      realData: {
        by: REQUESTER,
        confirmation: 'Shop',
        at: new Date().toISOString(),
        generation: 1,
        databases: [NEW, EMPTY],
        withoutAnonymization: true,
      },
      dataWanted: { again: { generation: 1, from: 'real' } },
    });
    w.protection.becomes = 'failed';
    expect(await w.drive()).toBe(S.FAILED);
    w.protection.becomes = 'completed';
    await w.service.retry(USER, w.instance.projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
    expect(jobs()).toHaveLength(2);
    expect(data().runs.find((r) => r.kind === 'copy').backup.artifactId).toBe(
      'taken-2',
    );
    now.mockRestore();
  });

  it.each([
    ['pending', 61, 'did not start within an hour'],
    ['running', 6 * 60 + 1, 'was not over after 6 hours'],
  ])(
    'is not waited for without end while it is %s',
    async (status, minutes, reason) => {
      await w.drive();
      await ask();
      w.protection.becomes = status;
      await pass(4);
      const { fresh } = data();
      fresh.of.postgres.since = new Date(
        Date.now() - minutes * 60_000,
      ).toISOString();
      did().length = 0;
      expect(await w.drive()).toBe(S.FAILED);
      expect(w.instance.lastError).toContain(reason);
      expect(count('drop')).toBe(0);
    },
  );

  it('is another one each time it is asked for, once the last was loaded', async () => {
    await w.drive();
    for (const taken of ['taken-1', 'taken-2']) {
      await ask();
      expect(await w.drive()).toBe(S.READY);
      const [last] = data()
        .runs.filter((r) => r.kind === 'copy')
        .slice(-1);
      expect(last.backup.artifactId).toBe(taken);
    }
    expect(jobs()).toHaveLength(2);
  });

  describe('one that was given up while it waited', () => {
    const onReady = async () => {
      await w.drive();
      await ask();
    };
    const onNew = async () => {
      Object.assign(w.instance, {
        realData: {
          by: REQUESTER,
          confirmation: 'Shop',
          at: new Date().toISOString(),
          generation: 1,
          databases: [NEW, EMPTY],
          withoutAnonymization: true,
        },
        dataWanted: { again: { generation: 1, from: 'real' } },
      });
    };
    const givenUp = async (status: string, first = onReady) => {
      await first();
      w.protection.becomes = status;
      await pass(4);
      data().fresh.of.postgres.since = new Date(
        Date.now() - 7 * 3_600_000,
      ).toISOString();
      expect(await w.drive()).toBe(S.FAILED);
      expect(jobs()).toHaveLength(1);
    };
    const taken = () =>
      data().runs.find((r) => r.kind === 'copy' && r.state === 'done').backup
        .artifactId;
    /** The same request, or another one for the same copy. */
    const retried = () => w.service.retry(USER, w.instance.projectId, INSTANCE);

    it.each([
      ['pending', 'asked for again', ask, onReady],
      ['pending', 'tried again', retried, onNew],
      ['running', 'tried again', retried, onNew],
    ])(
      'and is still %s is the one that is waited for when it is %s',
      async (status, _how, again, first) => {
        await givenUp(status, first);
        await again();
        await pass(6);
        expect(jobs()).toHaveLength(1);
        expect(w.instance.state).toBe(S.PREPARING);
        w.protection.becomes = 'completed';
        expect(await w.drive()).toBe(S.READY);
        expect([jobs().length, taken()]).toEqual([1, 'taken-1']);
      },
    );

    it('and is over meanwhile is the one that is loaded when the same is tried again, however late', async () => {
      await givenUp('running', onNew);
      const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
      w.instance.realData.at = ago(75).toISOString();
      const artifact = {
        ...w.protection.gives,
        id: 'taken-1',
        createdAt: ago(72),
      };
      Object.assign(jobs()[0], {
        status: 'completed',
        startedAt: ago(74),
        artifact,
      });
      w.backups.kept.push(artifact);
      await retried();
      expect(await w.drive()).toBe(S.READY);
      expect([jobs().length, taken()]).toEqual([1, 'taken-1']);
    });

    it.each(['running', 'completed'])(
      'and is %s when it is asked for again is not new any more',
      async (status) => {
        await givenUp('running');
        const [first] = jobs();
        if (status === 'completed') {
          first.status = status;
          first.artifact = { id: 'before', createdAt: new Date() };
        }
        await new Promise((go) => setTimeout(go, 5));
        const asked = Date.now();
        await ask();
        await pass(4);
        expect(jobs()).toHaveLength(2);
        w.protection.becomes = 'completed';
        expect(await w.drive()).toBe(S.READY);
        const last = jobs().at(-1);
        expect(taken()).toBe(last.artifact.id);
        expect(+last.startedAt).toBeGreaterThanOrEqual(asked);
      },
    );

    it.each([
      [
        'failed meanwhile',
        () => Object.assign(jobs()[0], { status: 'failed' }),
      ],
      ['is gone', () => (jobs().length = 0)],
    ])('and %s is not in the way of a new one', async (_what, change) => {
      await givenUp('pending');
      const { id } = data().fresh.of.postgres;
      change();
      w.protection.becomes = 'completed';
      await ask();
      expect(await w.drive()).toBe(S.READY);
      const last = jobs().at(-1);
      expect(last.triggerContext.takenFor).not.toBe(id);
      expect(taken()).toBe(last.artifact.id);
    });

    it('is waited for once more and no longer, so that one that is stuck is not in the way for ever', async () => {
      await givenUp('pending');
      await ask();
      await pass(4);
      data().fresh.of.postgres.since = new Date(
        Date.now() - 61 * 60_000,
      ).toISOString();
      expect(await w.drive()).toBe(S.FAILED);
      expect(w.instance.lastError).toContain('did not start within an hour');
      expect(jobs()).toHaveLength(1);
      await ask();
      await pass(4);
      expect(jobs()).toHaveLength(2);
    });
  });

  it('is not taken once whoever asked may not change the original any more', async () => {
    await w.drive();
    await ask();
    w.access.refuses.add('app:write postgres');
    did().length = 0;
    expect(await w.drive()).toBe(S.FAILED);
    expect(jobs()).toEqual([]);
    expect(count('drop')).toBe(0);
  });

  it('never has the data of now when its backup is not known any more', async () => {
    await w.drive();
    await ask();
    await pass(3);
    delete data().fresh;
    w.protection.becomes = 'pending';
    for (let i = 0; i < 12; i++) {
      await w.executor.advance(INSTANCE).catch(() => null);
      w.settleReleases();
    }
    const runs = data().runs.filter((r) => r.kind === 'copy');
    expect(runs.every((r) => r.backup)).toBe(true);
  });
});
