jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { DbRestorePlanner } from './db-restore/restore-planner';
import { RunDbRestoreProcessor } from './run-db-restore.processor';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';

const SOURCE = 'eef3d3f8-0000-4000-8000-000000000001';
const BASE_AT = new Date('2026-09-26T21:18:07Z');
const LAST_ARCHIVED = '2026-09-26T21:22:36.000Z';

interface Scenario {
  engine: 'postgres' | 'mariadb' | 'postgres-dump' | 'mariadb-dump';
  recoveryTargetTime?: Date;
  artifactIsNewest?: boolean;
  liveInfo?: boolean;
  installError?: string;
  installEnds?: CatalogInstallStatus;
  secondInstallEnds?: CatalogInstallStatus;
  endedBeforeTarget?: boolean;
  /** Tables a dump put in the new database; absent for the other engines. */
  loadedTables?: number;
  engineVersion?: string;
  imageTag?: string;
  /** The repository holds the base and no change after it. */
  noChanges?: boolean;
  summary?: Record<string, unknown>;
  /** What is in the storage, read there; null when it does not answer. */
  stored?: Record<string, unknown> | null;
  newestSummary?: Record<string, unknown>;
  /** What the new database says of why it is not restored, one look after the other. */
  refusals?: Array<Record<string, unknown> | null>;
  /** Whether the storage itself says that the log is not there. */
  standsAlone?: boolean | null;
  /** The original answers again after the first time it did not. */
  answersLater?: boolean;
  /** The original as Flui still has it, when it does. */
  source?: Record<string, unknown>;
  /** Looks at the first install before it ends. */
  installLooks?: number;
}

function run(s: Scenario) {
  const artifact = {
    id: 'art-1',
    engine: s.engine,
    engineClass: 'database',
    engineRef: '20260926-211800F',
    engineVersion: s.engineVersion,
    createdAt: BASE_AT,
    manifestSummary: { applicationId: SOURCE, ...s.summary },
    locations: [{ role: 'primary', destinationId: 'dest-1' }],
  };
  const buildRestoreEnv = jest.fn().mockReturnValue({});
  let asked = 0;
  const engine = {
    engine: s.engine,
    catalogSlug: s.engine === 'postgres' ? 'postgresql' : 'mariadb',
    restoreEnvPrefix: s.engine === 'postgres' ? 'FLUI_PG_' : 'FLUI_MARIADB_',
    replaysToEndWithoutTarget: s.engine === 'postgres',
    info: jest.fn(async () => {
      if (s.liveInfo === false && !(s.answersLater && asked++)) {
        throw new Error('source pod gone');
      }
      return {
        latestLabel: artifact.engineRef,
        oldestRecoverable: BASE_AT.toISOString(),
        newestRecoverable: s.noChanges ? null : LAST_ARCHIVED,
        backupCount: 1,
      };
    }),
    buildRestoreEnv,
    identityEnv: jest.fn().mockReturnValue({}),
    endedBeforeTarget: jest.fn().mockResolvedValue(!!s.endedBeforeTarget),
    lastChangeOf: jest
      .fn()
      .mockResolvedValue({ at: BASE_AT, beforeCopy: true }),
    ...(s.stored === undefined
      ? {}
      : {
          changesInStorage: jest.fn(async () => {
            if (!s.stored) throw new Error('503');
            return s.stored;
          }),
        }),
    ...(s.refusals
      ? { restoreRefused: jest.fn(async () => s.refusals.shift() ?? null) }
      : {}),
    copyStandsAlone: jest.fn(async () => {
      if (s.standsAlone === null) throw new Error('503');
      return !!s.standsAlone;
    }),
    ...(s.loadedTables === undefined
      ? {}
      : {
          loadIntoRestored: jest
            .fn()
            .mockResolvedValue({ tables: s.loadedTables }),
        }),
  };
  let looks = s.installLooks ?? 0;
  const install: Record<string, unknown> = {
    id: 'inst-1',
    userId: 'u1',
    status: s.installEnds ?? CatalogInstallStatus.RUNNING,
    errorMessage: s.installError,
    applicationIds: ['new-app'],
  };
  const second: Record<string, unknown> = {
    id: 'inst-2',
    userId: 'u1',
    status: s.secondInstallEnds ?? CatalogInstallStatus.RUNNING,
    applicationIds: ['new-app-2'],
  };
  const installer = {
    install: jest
      .fn()
      .mockImplementationOnce(async (...asked: unknown[]) => ({
        install: Object.assign(install, { restored: asked[5] }),
      }))
      .mockImplementationOnce(async (...asked: unknown[]) => ({
        install: Object.assign(second, { restored: asked[5] }),
      })),
    uninstall: jest.fn().mockResolvedValue({}),
  };
  const row: Record<string, unknown> = {
    id: 'rj-1',
    artifactId: 'art-1',
    userId: 'u1',
    sourceDestinationId: 'dest-1',
    recoveryTargetTime: s.recoveryTargetTime ?? null,
    targetSelector: { newInstall: { name: 'pg-restored', clusterId: 'c1' } },
  };
  const restoreRepo = {
    findById: jest.fn(async () => ({ ...row })),
    update: jest.fn(async (_id: string, patch: object) => {
      Object.assign(row, patch);
    }),
  };
  const processor = new RunDbRestoreProcessor(
    { update: jest.fn() } as never,
    {
      findOne: jest.fn().mockResolvedValue(s.source ?? null),
      save: jest.fn(),
    } as never,
    {
      findOne: jest.fn(async ({ where }: any) => {
        if (where.id === 'inst-2') return second;
        return looks-- > 0
          ? { ...install, status: CatalogInstallStatus.INSTALLING }
          : install;
      }),
      find: jest.fn(async () =>
        [install, second].filter(
          (made, n) =>
            installer.install.mock.calls.length > n &&
            !installer.uninstall.mock.calls.some(([id]) => id === made.id),
        ),
      ),
      update: jest.fn(),
    } as never,
    { findOne: jest.fn().mockResolvedValue(null) } as never,
    restoreRepo as never,
    {
      findArtifact: jest.fn().mockResolvedValue(artifact),
      findLatestDbArtifactForApp: jest
        .fn()
        .mockResolvedValue(
          s.artifactIsNewest === false
            ? { id: 'art-2', manifestSummary: s.newestSummary }
            : artifact,
        ),
    } as never,
    { findById: jest.fn().mockResolvedValue({ id: 'dest-1' }) } as never,
    { forEngine: jest.fn().mockReturnValue(engine) } as never,
    {
      findPublishedBySlug: jest.fn().mockResolvedValue({
        manifest: {
          spec: {
            env: [{ name: `${engine.restoreEnvPrefix}RESTORE` }],
            image: { repository: 'library/postgres', tag: s.imageTag },
          },
        },
      }),
      listPublished: jest.fn().mockResolvedValue([]),
    } as never,
    installer as never,
  );
  const done = processor.handle({
    data: { restoreJobId: 'rj-1', operationId: 'op-1' },
  } as never);
  const envArgs = (call = 0) => {
    const [, , target, set] = buildRestoreEnv.mock.calls[call];
    return { target, set };
  };
  return { done, envArgs, installer, restoreRepo, row, engine };
}

describe('RunDbRestoreProcessor — the names a new database is given', () => {
  const names = (component: string | undefined, namedByInstall: string[]) => {
    const planner = Object.create(DbRestorePlanner.prototype);
    const env = planner.restoreEnvBuilder(
      {
        sourceApp: null,
        summary: { identities: { user: 'lab-1', database: 'lab-1' } },
        sourceAppId: SOURCE,
      },
      {
        buildRestoreEnv: () => ({}),
        loadIntoRestored: () => undefined,
        identityEnv: ({ user, database }: any) => ({
          POSTGRES_USER: user,
          POSTGRES_DB: database,
        }),
      },
      { takes: { component }, sameNames: true, namedByInstall },
    );
    return env({ mode: 'latest' });
  };

  it('are those of the source, unless its entry always gives the same ones', () => {
    const both = { POSTGRES_USER: 'lab-1', POSTGRES_DB: 'lab-1' };
    expect(names(undefined, [])).toEqual(both);
    expect(names('postgres', ['POSTGRES_USER', 'POSTGRES_DB'])).toEqual(both);
    expect(names('db', [])).toEqual({});
  });
});

describe('RunDbRestoreProcessor — which data a restore brings back', () => {
  it('postgres, no time, newest backup: replays the whole archive instead of stopping at the base', async () => {
    const r = run({ engine: 'postgres' });
    await r.done;
    expect(r.envArgs()).toEqual({ target: undefined, set: undefined });
  });

  it('mariadb, no time, newest backup: replays every archived log instead of the base alone', async () => {
    const before = Date.now();
    const r = run({ engine: 'mariadb' });
    await r.done;
    const { target, set } = r.envArgs();
    expect(set).toBeUndefined();
    expect((target as Date).getTime()).toBeGreaterThanOrEqual(before);
  });

  it('no time, an older backup chosen on purpose: that backup as it stood', async () => {
    const r = run({ engine: 'postgres', artifactIsNewest: false });
    await r.done;
    expect(r.envArgs()).toEqual({ target: undefined, set: '20260926-211800F' });
  });

  it('postgres, a time after everything archived: recovers to the end rather than failing', async () => {
    const r = run({
      engine: 'postgres',
      recoveryTargetTime: new Date('2026-09-26T21:23:30Z'),
    });
    await r.done;
    expect(r.envArgs()).toEqual({ target: undefined, set: undefined });
  });

  it.each<Scenario['engine']>(['postgres', 'mariadb'])(
    '%s, a time after everything archived: says up to when the data is',
    async (engine) => {
      const r = run({
        engine,
        recoveryTargetTime: new Date('2026-09-26T21:23:30Z'),
      });
      await r.done;
      expect(r.row.previewResult).toMatchObject({
        restoresTo: new Date(LAST_ARCHIVED).toISOString(),
        warning: expect.stringMatching(/before the moment you chose/),
      });
    },
  );

  it('says both that it goes into another version and up to when it is', async () => {
    const r = run({
      engine: 'mariadb',
      engineVersion: '11.8.10',
      imageTag: '11.4',
      recoveryTargetTime: new Date('2026-09-26T21:23:30Z'),
    });
    await r.done;
    const { warning } = r.row.previewResult as { warning: string };
    expect(warning).toMatch(/goes into version 11.*before the moment/);
  });

  it('a time between two writes stays a point-in-time recovery', async () => {
    const at = new Date('2026-09-26T21:18:20Z');
    const r = run({ engine: 'postgres', recoveryTargetTime: at });
    await r.done;
    expect(r.envArgs()).toEqual({ target: at, set: undefined });
  });

  it('removes the install it created when the restore fails', async () => {
    const r = run({
      engine: 'postgres',
      recoveryTargetTime: new Date('2026-09-26T21:18:20Z'),
      installEnds: CatalogInstallStatus.FAILED,
    });
    await expect(r.done).rejects.toThrow(/removed/);
    expect(r.installer.uninstall).toHaveBeenCalledWith('inst-1', 'u1');
  });

  it('recovers everything archived when Postgres says nothing came after the moment', async () => {
    const r = run({
      engine: 'postgres',
      recoveryTargetTime: new Date('2026-09-26T21:22:30Z'),
      installEnds: CatalogInstallStatus.FAILED,
      endedBeforeTarget: true,
    });
    await r.done;
    expect(r.installer.uninstall).toHaveBeenCalledWith('inst-1', 'u1');
    expect(r.installer.install).toHaveBeenCalledTimes(2);
    expect(r.envArgs(1)).toEqual({ target: undefined, set: undefined });
  });

  describe('when no change after the copy was ever saved', () => {
    const updates = (r: ReturnType<typeof run>) =>
      r.restoreRepo.update.mock.calls.map((c: any[]) => c[1].previewResult);

    it('says which moment comes back before it starts', async () => {
      const r = run({ engine: 'mariadb', noChanges: true });
      await r.done;

      expect(r.envArgs()).toEqual({
        target: undefined,
        set: '20260926-211800F',
      });
      const said = {
        restoresTo: BASE_AT.toISOString(),
        warning: expect.stringContaining('2026-09-26 21:18:07 UTC'),
      };
      expect(updates(r).find(Boolean)).toEqual(said);
      expect(
        r.restoreRepo.update.mock.invocationCallOrder[
          updates(r).findIndex(Boolean)
        ],
      ).toBeLessThan(r.installer.install.mock.invocationCallOrder[0]);
      expect(updates(r).at(-1)).toMatchObject(said);
    });

    // What its backup says is of that day: more may have been saved since.
    const gone = {
      engine: 'mariadb' as const,
      liveInfo: false,
      summary: { changesNotSaved: true },
    };

    it('replays what there is of a database that is gone, whatever its backup said', async () => {
      const r = run(gone);
      await r.done;
      expect(r.envArgs().target).toBeInstanceOf(Date);
      expect(r.installer.install).toHaveBeenCalledTimes(1);
      expect(r.row.previewResult).toMatchObject({
        warning: expect.stringMatching(/cannot tell up to when/),
      });
    });

    it.each([
      ['no change at all', { any: false, afterCopy: false, lastAt: null }],
      [
        'only changes from before it',
        {
          any: true,
          afterCopy: false,
          lastAt: new Date('2026-09-20T10:00:00Z'),
        },
      ],
    ])(
      'takes the copy alone when its storage has %s',
      async (_what, stored) => {
        const r = run({ ...gone, stored });
        await r.done;
        expect(r.installer.install).toHaveBeenCalledTimes(1);
        expect(r.envArgs()).toEqual({
          target: undefined,
          set: '20260926-211800F',
        });
        expect(r.row).toMatchObject({
          status: 'completed',
          previewResult: {
            restoresTo: BASE_AT.toISOString(),
            warning: expect.stringContaining('2026-09-26 21:18:07 UTC'),
          },
        });
      },
    );

    it.each([
      [
        'there are changes to replay',
        { any: true, afterCopy: true, lastAt: new Date(LAST_ARCHIVED) },
      ],
      ['nobody knows whether there are', null],
    ])(
      'fails, and says why, when the replay fails and %s',
      async (_what, stored) => {
        const r = run({
          ...gone,
          stored,
          installEnds: CatalogInstallStatus.FAILED,
          installError: 'could not fetch binlog.000004: 503',
        });
        await expect(r.done).rejects.toThrow(/could not fetch.*503.*removed/s);
        expect(r.installer.install).toHaveBeenCalledTimes(1);
        expect(r.row.status).toBe('failed');
      },
    );

    it('still tries a moment after a copy that nothing was written after', async () => {
      const r = run({
        ...gone,
        stored: { any: true, afterCopy: false, lastAt: BASE_AT },
        recoveryTargetTime: new Date('2026-09-26T21:19:00Z'),
      });
      await r.done;
      expect(r.row.status).toBe('completed');
    });

    it('refuses a moment after the copy before creating anything', async () => {
      const r = run({
        engine: 'mariadb',
        noChanges: true,
        recoveryTargetTime: new Date('2026-09-26T21:19:00Z'),
      });
      await expect(r.done).rejects.toThrow(
        /Restore without a time.*Nothing was created/,
      );
      expect(r.installer.install).not.toHaveBeenCalled();
    });
  });

  describe('a moment, when the original is gone', () => {
    const at = (time: string, more: Partial<Scenario> = {}) =>
      run({
        engine: 'mariadb',
        liveInfo: false,
        artifactIsNewest: false,
        newestSummary: { newestRecoverable: '2026-09-26T21:20:00Z' },
        stored: {
          any: true,
          afterCopy: true,
          lastAt: new Date('2026-09-26T21:30:00Z'),
        },
        recoveryTargetTime: new Date(time),
        ...more,
      });

    it('after all that was saved: says up to when the data is', async () => {
      const r = at('2026-09-26T21:40:00Z');
      await r.done;
      expect(r.row.previewResult).toMatchObject({
        restoresTo: '2026-09-26T21:30:00.000Z',
        warning: expect.stringMatching(/before the moment you chose/),
      });
    });

    it('that a later backup says was saved: nothing to say', async () => {
      const r = at('2026-09-26T21:19:00Z');
      await r.done;
      expect(r.row.previewResult).not.toHaveProperty('warning');
      expect(r.row.previewResult).toMatchObject({
        restoresTo: '2026-09-26T21:19:00.000Z',
      });
    });

    it('is never replayed past, though the clock of the storage may be behind', async () => {
      const r = at('2026-09-26T21:40:00Z');
      await r.done;
      expect(r.envArgs()).toEqual({
        target: new Date('2026-09-26T21:40:00Z'),
        set: undefined,
      });
    });

    it.each<[string, Partial<Scenario>]>([
      ['it may have been still on its way', {}],
      ['the storage cannot be read from here', { stored: null }],
    ])('says it cannot tell when %s', async (_what, more) => {
      const r = at('2026-09-26T21:25:00Z', more);
      await r.done;
      expect(r.row.previewResult).toMatchObject({
        warning: expect.stringMatching(/could not be asked/),
      });
    });
  });

  describe('all there is, when the original cannot be asked', () => {
    const lastAt = new Date('2026-09-26T21:30:00Z');

    it.each<Scenario['engine']>(['postgres', 'mariadb'])(
      '%s: says up to when it is',
      async (engine) => {
        const r = run({
          engine,
          liveInfo: false,
          stored: { any: true, afterCopy: true, lastAt },
        });
        await r.done;
        expect(r.row).toMatchObject({
          status: 'completed',
          previewResult: {
            restoresTo: lastAt.toISOString(),
            warning: expect.stringMatching(
              /could not be asked.*2026-09-26 21:30:00 UTC/,
            ),
          },
        });
        expect(r.installer.install).toHaveBeenCalledTimes(1);
      },
    );

    it.each<Scenario['engine']>(['postgres', 'mariadb'])(
      '%s: says that nobody knows when its storage does not answer',
      async (engine) => {
        const r = run({ engine, liveInfo: false, stored: null });
        await r.done;
        expect(r.row.previewResult).toMatchObject({
          warning: expect.stringMatching(/cannot tell up to when/),
        });
        expect(r.row.previewResult).not.toHaveProperty('restoresTo');
      },
    );

    it.each<[string, Partial<Scenario>]>([
      ['an older copy', { artifactIsNewest: false }],
      ['a dump', { engine: 'postgres-dump', loadedTables: 3 }],
    ])('says the moment and nothing else of %s', async (_what, more) => {
      const r = run({
        engine: 'postgres',
        liveInfo: false,
        stored: null,
        ...more,
      });
      await r.done;
      expect(r.row.previewResult).toMatchObject({
        restoresTo: BASE_AT.toISOString(),
      });
      expect(r.row.previewResult).not.toHaveProperty('warning');
    });

    it('postgres, a moment nothing was archived after: says what it has instead', async () => {
      const r = run({
        engine: 'postgres',
        liveInfo: false,
        stored: { any: true, afterCopy: true, lastAt },
        recoveryTargetTime: new Date('2026-09-26T21:25:00Z'),
        installEnds: CatalogInstallStatus.FAILED,
        endedBeforeTarget: true,
      });
      await r.done;
      expect(r.row.previewResult).toMatchObject({
        restoresTo: '2026-09-26T21:25:00.000Z',
        warning: expect.stringMatching(/last change that was saved before it/),
      });
    });
  });

  describe('why its companion did not restore it', () => {
    const jump = 'Some changes are missing from the backup storage.';
    const refused = (more: Partial<Scenario> = {}) =>
      run({
        engine: 'mariadb',
        installLooks: 3,
        installEnds: CatalogInstallStatus.FAILED,
        installError: 'BackOff restarting failed container',
        ...more,
      });

    beforeEach(() =>
      jest
        .spyOn(global, 'setTimeout')
        .mockImplementation(((f: () => void) => setImmediate(f)) as never),
    );
    afterEach(() => jest.restoreAllMocks());

    it('is told, though it says it only once', async () => {
      const r = refused({ refusals: [null, { said: jump }, null, null] });
      await expect(r.done).rejects.toThrow(
        /did not start: Some changes are missing from the backup storage\./,
      );
      expect(r.row.errorMessage).not.toMatch(/BackOff/);
    });

    describe('when the log its last copy ends in never arrived', () => {
      const lost = {
        liveInfo: false,
        stored: {
          any: true,
          afterCopy: true,
          lastAt: new Date('2026-09-26T21:30:00Z'),
        },
        standsAlone: true,
      };
      const missing = () => [
        { said: 'A log is missing.', missingLog: 'binlog.000004' },
      ];

      it('brings back that copy, and says what is not in it', async () => {
        const r = refused({ ...lost, refusals: missing() });
        await r.done;
        expect(r.engine.copyStandsAlone).toHaveBeenCalledWith(
          SOURCE,
          expect.objectContaining({ engineRef: '20260926-211800F' }),
          'binlog.000004',
        );
        expect(r.installer.uninstall).toHaveBeenCalledWith('inst-1', 'u1');
        expect(r.envArgs(1)).toEqual({
          target: undefined,
          set: '20260926-211800F',
        });
        expect(r.row).toMatchObject({
          status: 'completed',
          previewResult: {
            createdInstallId: 'inst-2',
            restoresTo: BASE_AT.toISOString(),
            warning: expect.stringMatching(
              /are not in the backup storage.*data of that copy.*changes made after it are not there/,
            ),
          },
        });
        expect((r.row.previewResult as any).warning).not.toMatch(/21:30:00/);
      });

      it('does not say that they are lost while Flui still has the original', async () => {
        const r = refused({
          ...lost,
          refusals: missing(),
          source: { id: SOURCE, status: 'stopped', env: [] },
        });
        await r.done;
        const { warning } = r.row.previewResult as { warning: string };
        expect(warning).toMatch(
          /did not answer.*may still have them.*once it answers.*restore again/,
        );
        expect(warning).not.toMatch(/are not there/);
      });

      it.each<[string, Partial<Scenario>]>([
        [
          'anything else stopped it',
          { refusals: [{ said: 'The storage did not answer.' }] },
        ],
        ['the storage has the log', { standsAlone: false }],
        ['the storage cannot be listed', { standsAlone: null }],
        ['the original is there to save it', { liveInfo: true }],
        ['the original answers again', { answersLater: true }],
        [
          'a moment was asked for',
          { recoveryTargetTime: new Date('2026-09-26T21:25:00Z') },
        ],
      ])('fails as before when %s', async (_what, more) => {
        const r = refused({ ...lost, refusals: missing(), ...more });
        await expect(r.done).rejects.toThrow(/did not start: .*is being/s);
        expect(r.installer.install).toHaveBeenCalledTimes(1);
      });
    });
  });

  it('says so when the dump it loaded held no tables', async () => {
    const empty = run({ engine: 'postgres', loadedTables: 0 });
    await empty.done;
    expect(empty.restoreRepo.update).toHaveBeenLastCalledWith(
      'rj-1',
      expect.objectContaining({
        previewResult: expect.objectContaining({
          warning: expect.stringContaining('no tables'),
        }),
      }),
    );

    const full = run({ engine: 'postgres', loadedTables: 3 });
    await full.done;
    expect(
      (full.restoreRepo.update.mock.lastCall![1] as any).previewResult.warning,
    ).toBeUndefined();
  });

  it('refuses files of a PostgreSQL of another major version before installing anything', async () => {
    const r = run({
      engine: 'postgres',
      engineVersion: '16.4',
      imageTag: '17',
    });
    await expect(r.done).rejects.toThrow(/version/);
    expect(r.installer.install).not.toHaveBeenCalled();
  });

  it.each<[string, Scenario['engine'], number | undefined, string, string]>([
    ['the files of a later MariaDB', 'mariadb', undefined, '11.8.10', '11.4'],
    ['a dump of a later MariaDB', 'mariadb-dump', 3, '12.3.4', '11.8'],
    ['a dump that goes into the tag 11', 'mariadb-dump', 3, '12.3.4', '11'],
    ['files that go into the tag 11', 'mariadb', undefined, '12.3.4', '11'],
  ])(
    'tries %s, as it always did, and says so',
    async (_what, engine, loadedTables, engineVersion, imageTag) => {
      const r = run({ engine, loadedTables, engineVersion, imageTag });
      await r.done;
      expect(r.row.status).toBe('completed');
      expect(r.row.previewResult).toMatchObject({
        warning: expect.stringMatching(/goes into version 11/),
      });
    },
  );

  it('tries a PostgreSQL dump from a later version, and says so before it starts', async () => {
    const r = run({
      engine: 'postgres-dump',
      loadedTables: 3,
      engineVersion: '18.4',
      imageTag: '17-alpine',
    });
    await r.done;
    expect(r.installer.install).toHaveBeenCalledTimes(1);
    const said = r.restoreRepo.update.mock.calls.map(
      (c: any[]) => c[1].previewResult?.warning,
    );
    const first = said.findIndex(Boolean);
    expect(said[first]).toContain('version 18');
    expect(r.restoreRepo.update.mock.invocationCallOrder[first]).toBeLessThan(
      r.installer.install.mock.invocationCallOrder[0],
    );
    expect(said.at(-1)).toContain('version 18');
  });

  it.each([
    ['the same major version', undefined, '17.2', '17-dev'],
    ['a dump from an older major version', 3, '16.4', '17-dev'],
    ['a backup that never recorded its version', undefined, undefined, '17'],
    ['a server whose version is not known', undefined, '16.4', 'latest'],
  ])(
    'restores %s as before',
    async (_what, loadedTables, engineVersion, imageTag) => {
      const r = run({
        engine: 'postgres',
        loadedTables,
        engineVersion,
        imageTag,
      });
      await r.done;
      expect(r.installer.install).toHaveBeenCalledTimes(1);
    },
  );
});
