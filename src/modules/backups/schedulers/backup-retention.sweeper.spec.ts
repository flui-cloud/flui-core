// The registry pulls in the Kubernetes client, which ships ESM while this
// project's jest transforms only `jose`. Nothing here reaches it: the engine
// lookup is stubbed below.
jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  CoreV1Api: class {},
  Exec: class {},
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));

import { matches } from '../../sandbox/testing/memory-repository';
import { BackupRetentionSweeper } from './backup-retention.sweeper';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';

/**
 * Every test here is about a deletion that must NOT happen.
 *
 * The reaper runs unattended against data a user cannot get back, so the value
 * is entirely in its refusals: the pruning itself is one delete call, while a
 * missing refusal is silent data loss discovered on the day of a recovery.
 */
describe('BackupRetentionSweeper', () => {
  function make(
    opts: {
      expired?: any[];
      jobs?: any[];
      siblings?: number;
      inFlightRestores?: number;
      deleteObjects?: jest.Mock;
      listKeys?: string[];
      selfPruningEngines?: string[];
      dbPolicy?: any;
      dbArtifacts?: any[];
      newestDbArtifact?: any;
      engineKeys?: (appId: string, ref: string) => string[];
      pathPrefix?: string;
      platformRows?: any[];
      dumpPolicies?: any[];
      dumpRows?: any[];
      lastBackups?: any[];
      eraseFails?: boolean;
      metadata?: object;
    } = {},
  ) {
    const erased: string[] = [];
    const deletedArtifacts: string[] = [];
    const artifactRepo = {
      find: jest.fn(async (q: any) => {
        if (q?.where?.engineClass === 'platform') {
          return opts.platformRows ?? [];
        }
        if (q?.where?.engineClass === 'database') {
          return q.where.engine
            ? (opts.dumpRows ?? [])
            : (opts.dbArtifacts ?? []);
        }
        return opts.expired ?? [];
      }),
      // A different row by default, so a test is not accidentally exercising
      // the newest-base refusal when it means to exercise something else.
      findOne: jest.fn(async () => opts.newestDbArtifact ?? { id: 'a-newest' }),
      count: jest.fn(async () => opts.siblings ?? 5),
      delete: jest.fn(async (q: any) => {
        deletedArtifacts.push(q.id);
        return {};
      }),
      update: jest.fn(async () => ({})),
    };
    const locationRepo = {
      find: jest.fn(async () => [
        { artifactId: 'a1', destinationId: 'd1', objectKeyPrefix: 'flui/x/' },
      ]),
      delete: jest.fn(async () => ({})),
    };
    const jobRepo = {
      find: jest.fn(async () => opts.jobs ?? [{ id: 'j1', policyId: 'p1' }]),
    };
    const restoreRepo = {
      count: jest.fn(async () => opts.inFlightRestores ?? 0),
    };
    const destRepo = {
      findOne: jest.fn(async () => ({ id: 'd1', provider: 'scaleway' })),
    };
    const destinations = {
      toCredentials: jest.fn(() => ({ pathPrefix: opts.pathPrefix })),
    };
    const deleteObjects = opts.deleteObjects ?? jest.fn(async () => {});
    const storage = {
      forProvider: jest.fn(() => ({
        listObjects: jest.fn(async () => ({
          keys: opts.listKeys ?? ['flui/x/a', 'flui/x/b'],
          hasMore: false,
        })),
        deleteObjects,
      })),
    };
    const sweeper = new BackupRetentionSweeper(
      artifactRepo as any,
      locationRepo as any,
      jobRepo as any,
      restoreRepo as any,
      destRepo as any,
      destinations as any,
      storage as any,
      {
        forEngine: (e: string) => {
          const known = opts.selfPruningEngines ?? ['postgres'];
          if (e === 'something-from-the-future') {
            throw new Error('No continuous-backup engine is registered');
          }
          return {
            selfPrunesRepository: known.includes(e ?? 'postgres'),
            artifactObjectKeys: opts.engineKeys,
            ...(e?.endsWith('-dump') ? { pointInTime: false } : {}),
          };
        },
        all: () => [
          { engine: 'postgres' },
          { engine: 'postgres-dump', pointInTime: false },
        ],
      } as any,
      {
        findDbPolicyForApp: jest.fn(async () =>
          opts.dbPolicy === null
            ? null
            : (opts.dbPolicy ?? { id: 'p1', retentionMaxCopies: 2 }),
        ),
        findDbPoliciesByEngine: jest.fn(async () => opts.dumpPolicies ?? []),
      } as any,
      {
        over: async () => opts.lastBackups ?? [],
        erase: async ({ id }: { id: string }) => {
          erased.push(id);
          if (opts.eraseFails) throw new Error('the storage is away');
        },
      } as any,
      { findOne: async () => ({ id: 'app1', metadata: opts.metadata }) } as any,
    );
    return {
      sweeper,
      erased,
      artifactRepo,
      locationRepo,
      deletedArtifacts,
      deleteObjects,
    };
  }

  const artifact = (over: Partial<any> = {}) => ({
    id: 'a1',
    backupJobId: 'j1',
    clusterId: 'c1',
    engineClass: BackupEngineClass.VOLUME_COPY,
    applicationId: 'app1',
    volumeName: 'data-pg-0',
    metadata: {},
    ...over,
  });

  it.each<[string, string | undefined, string[], boolean]>([
    ['is running empty', 'deployed', [], false],
    ['has lost where it was', undefined, [], false],
    ['loaded it', 'loaded', ['a1'], true],
    ['is over', 'reconciled', ['a1'], true],
    ['ended without anything to load', 'reconciled', [], false],
    ['is followed by another', 'repointed', ['a1'], true],
  ])(
    'keeps the dump a rebuild chose until it is loaded: one that %s',
    async (_what, phase, deleted, loaded) => {
      const { sweeper, deletedArtifacts } = make({
        expired: [artifact({ engineClass: BackupEngineClass.DATABASE })],
        metadata: {
          'flui.rebuild.data': { from: 'dump', artifactId: 'a1', loaded },
          ...(phase ? { rebuild: { phase } } : {}),
        },
      });
      await sweeper.sweep();
      expect(deletedArtifacts).toEqual(deleted);
    },
  );

  it.each([
    [undefined, []],
    [true, ['a1']],
  ])(
    'keeps the one an unfinished rebuild took before the present choice (loaded: %s)',
    async (loaded, deleted) => {
      const { sweeper, deletedArtifacts } = make({
        expired: [artifact({ engineClass: BackupEngineClass.DATABASE })],
        metadata: {
          'flui.rebuild.data': {
            from: 'dump',
            artifactId: 'a2',
            kept: 'a1',
            loaded,
          },
        },
      });
      await sweeper.sweep();
      expect(deletedArtifacts).toEqual(deleted);
    },
  );

  it.each([
    ['artifactId', undefined, []],
    ['kept', undefined, []],
    ['artifactId', true, ['a1']],
  ])(
    'keeps the copy of a volume an open choice names as %s (loaded: %s)',
    async (as, loaded, deleted) => {
      const { sweeper, deletedArtifacts } = make({
        expired: [artifact()],
        metadata: {
          'flui.rebuild.data': { from: 'volume', [as]: 'a1', loaded },
        },
      });
      await sweeper.sweep();
      expect(deletedArtifacts).toEqual(deleted);
    },
  );

  it('deletes the objects before the row', async () => {
    const order: string[] = [];
    const deleteObjects = jest.fn(async () => {
      order.push('objects');
    });
    const { sweeper, artifactRepo } = make({
      expired: [artifact()],
      deleteObjects,
    });
    artifactRepo.delete.mockImplementation(async () => {
      order.push('row');
      return {};
    });

    await sweeper.sweep();

    // The other order leaks storage nothing points at any more.
    expect(order).toEqual(['objects', 'row']);
  });

  it('never deletes the last copy of what it protects', async () => {
    const { sweeper, deletedArtifacts } = make({
      expired: [artifact()],
      siblings: 1,
    });

    await sweeper.sweep();

    // A window that has quietly emptied looks exactly like one that was never
    // set up, right up until somebody needs it.
    expect(deletedArtifacts).toEqual([]);
  });

  it('never deletes an artifact a running restore is reading', async () => {
    const { sweeper, deletedArtifacts } = make({
      expired: [artifact()],
      inFlightRestores: 1,
    });

    await sweeper.sweep();

    expect(deletedArtifacts).toEqual([]);
  });

  it('never touches a copy nobody scheduled', async () => {
    const { sweeper, deletedArtifacts } = make({
      expired: [artifact()],
      jobs: [{ id: 'j1', policyId: null }],
    });

    await sweeper.sweep();

    // An ad-hoc copy was made by a person; nothing scheduled it, so nothing
    // may unschedule it either.
    expect(deletedArtifacts).toEqual([]);
  });

  it('drops the row but never the objects of a self-pruning engine', async () => {
    const { sweeper, deletedArtifacts, deleteObjects } = make({
      expired: [artifact({ engineClass: BackupEngineClass.DATABASE })],
    });

    await sweeper.sweep();

    // pgBackRest owns that repository and expires it by its own retention;
    // deleting objects underneath it breaks a chain Flui does not own.
    expect(deleteObjects).not.toHaveBeenCalled();
    expect(deletedArtifacts).toEqual(['a1']);
  });

  it('never deletes objects under a kopia volume snapshot, only its row', async () => {
    const { sweeper, deletedArtifacts, deleteObjects } = make({
      expired: [artifact({ engine: 'kopia' })],
    });

    await sweeper.sweep();

    // Its location prefix is the application's whole repository.
    expect(deleteObjects).not.toHaveBeenCalled();
    expect(deletedArtifacts).toEqual(['a1']);
  });

  it('keeps the row of an engine that prunes neither itself nor through here', async () => {
    // The ninth deletion that must not happen, and the quietest. MariaDB has
    // no equivalent of `repo1-retention-full`: dropping its row on expiry
    // would leave the base backup and its binary logs in object storage,
    // still paid for and pointed at by nothing, while the ledger — built so
    // that "what protects this application" is one query — answered nothing.
    const { sweeper, deletedArtifacts, deleteObjects, artifactRepo } = make({
      expired: [
        artifact({
          engineClass: BackupEngineClass.DATABASE,
          engine: 'mariadb',
        }),
      ],
      selfPruningEngines: ['postgres'],
    });

    await sweeper.sweep();

    expect(deleteObjects).not.toHaveBeenCalled();
    expect(deletedArtifacts).toEqual([]);
    expect(artifactRepo.update).toHaveBeenCalledWith(
      'a1',
      expect.objectContaining({
        metadata: expect.objectContaining({ retentionUnenforced: true }),
      }),
    );
  });

  it('keeps the row of an engine this build has never heard of', async () => {
    // A backup taken by a version of Flui that supported an engine this one
    // does not. Keeping both the row and the objects is the only answer that
    // cannot destroy something it cannot understand.
    const { sweeper, deletedArtifacts, deleteObjects } = make({
      expired: [
        artifact({
          engineClass: BackupEngineClass.DATABASE,
          engine: 'something-from-the-future',
        }),
      ],
      selfPruningEngines: [],
    });

    await sweeper.sweep();

    expect(deleteObjects).not.toHaveBeenCalled();
    expect(deletedArtifacts).toEqual([]);
  });

  it('never deletes the newest base of a chain', async () => {
    // For a pile of independent copies "the last one" is the right unit. For a
    // chain it is not: deleting the newest keeps the row count healthy and
    // moves the END of the recoverable window backwards, so the window ends
    // earlier than the row claims. Shortening retention must shorten the
    // start, never the end.
    const { sweeper, deletedArtifacts } = make({
      expired: [
        artifact({
          engineClass: BackupEngineClass.DATABASE,
          engine: 'mariadb',
          applicationId: 'app-1',
          engineRef: 'base-newest',
        }),
      ],
      newestDbArtifact: { id: 'a1' },
      selfPruningEngines: [],
    });

    await sweeper.sweep();

    expect(deletedArtifacts).toEqual([]);
  });

  it('deletes a base backup through its engine, position file first', async () => {
    // The reverse of the upload order, and the reason it is a contract: a base
    // becomes visible to a reader when its position file lands, so removing
    // that first takes the whole base out of view in one operation. The other
    // order leaves, on any interruption, a base every reader still believes in
    // and none can fetch.
    const deleted: string[][] = [];
    const { sweeper, deletedArtifacts } = make({
      expired: [
        artifact({
          engineClass: BackupEngineClass.DATABASE,
          engine: 'mariadb',
          applicationId: 'app-1',
          engineRef: 'base-old',
        }),
      ],
      selfPruningEngines: [],
      engineKeys: (appId: string, ref: string) => [
        `mariadb/${appId}/base/${ref}/binlog_info`,
        `mariadb/${appId}/base/${ref}/base.mbstream`,
      ],
      pathPrefix: '/flui/dest-1/',
      deleteObjects: jest.fn(async (_c: any, keys: string[]) => {
        deleted.push(keys);
      }),
    });

    await sweeper.sweep();

    expect(deleted).toEqual([
      ['flui/dest-1/mariadb/app-1/base/base-old/binlog_info'],
      ['flui/dest-1/mariadb/app-1/base/base-old/base.mbstream'],
    ]);
    expect(deletedArtifacts).toEqual(['a1']);
  });

  it('records a failed prune on the row instead of retrying in silence', async () => {
    const { sweeper, artifactRepo } = make({
      expired: [artifact()],
      deleteObjects: jest.fn(async () => {
        throw new Error('bucket gone');
      }),
    });

    await sweeper.sweep();

    expect(artifactRepo.update).toHaveBeenCalledWith(
      'a1',
      expect.objectContaining({
        metadata: expect.objectContaining({
          pruneAttempts: 1,
          pruneLastError: 'bucket gone',
        }),
      }),
    );
  });

  it('caps how much one pass may delete', async () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      artifact({ id: `a${i}`, backupJobId: `j${i}` }),
    );
    const { sweeper, deletedArtifacts } = make({
      expired: many,
      jobs: many.map((a) => ({ id: a.backupJobId, policyId: 'p1' })),
    });

    await sweeper.sweep();

    expect(deletedArtifacts).toHaveLength(25);
  });

  describe('platform backups are kept by run, not by row', () => {
    const platformRow = (id: string, jobId: string, ref: string, day: number) =>
      artifact({
        id,
        backupJobId: jobId,
        engineClass: BackupEngineClass.PLATFORM,
        applicationId: undefined,
        volumeName: undefined,
        engineRef: ref,
        createdAt: new Date(Date.UTC(2026, 8, day)),
      });

    it('never deletes either half of the newest platform backup', async () => {
      // Each run writes two rows, so "another row exists" was met by the other
      // half of the same run and the last platform backup could be pruned.
      const rows = [
        platformRow('db-2', 'run-2', 'platform:db', 2),
        platformRow('keys-2', 'run-2', 'platform:keys', 2),
      ];
      const { sweeper, deletedArtifacts } = make({
        expired: rows,
        jobs: [{ id: 'run-2', policyId: 'p1' }],
        platformRows: rows,
        siblings: 2,
      });

      await sweeper.sweep();

      expect(deletedArtifacts).toEqual([]);
    });

    it('prunes an older run once a newer complete one exists', async () => {
      const rows = [
        platformRow('db-2', 'run-2', 'platform:db', 2),
        platformRow('keys-2', 'run-2', 'platform:keys', 2),
        platformRow('db-1', 'run-1', 'platform:db', 1),
        platformRow('keys-1', 'run-1', 'platform:keys', 1),
      ];
      const { sweeper, deletedArtifacts } = make({
        expired: rows.slice(2),
        jobs: [{ id: 'run-1', policyId: 'p1' }],
        platformRows: rows,
      });

      await sweeper.sweep();

      expect(deletedArtifacts).toHaveLength(2);
      expect(deletedArtifacts).toEqual(
        expect.arrayContaining(['db-1', 'keys-1']),
      );
    });

    it('keeps the last whole run when the newest is missing a part', async () => {
      const rows = [
        platformRow('db-3', 'run-3', 'platform:db', 3),
        platformRow('db-1', 'run-1', 'platform:db', 1),
        platformRow('keys-1', 'run-1', 'platform:keys', 1),
      ];
      const { sweeper, deletedArtifacts } = make({
        expired: rows.slice(1),
        jobs: [{ id: 'run-1', policyId: 'p1' }],
        platformRows: rows,
      });

      await sweeper.sweep();

      expect(deletedArtifacts).toEqual([]);
    });
  });

  describe('dumps are kept for the days their policy names', () => {
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
    const dump = (id: string, age: number) =>
      artifact({
        id,
        backupJobId: `j-${id}`,
        engineClass: BackupEngineClass.DATABASE,
        engine: 'postgres-dump',
        applicationId: 'app-1',
        volumeName: undefined,
        engineRef: `dump-${id}`,
        createdAt: daysAgo(age),
      });
    const policy = (over: any = {}) => ({
      id: 'p1',
      engine: 'postgres-dump',
      scopeSelector: { applicationIds: ['app-1'] },
      retentionDays: 7,
      ...over,
    });

    it('keeps every dump inside the window, well past a count of two', async () => {
      const rows = [0, 1, 2, 3, 4, 5, 6].map((d) => dump(`d${d}`, d + 0.1));
      const { sweeper, deletedArtifacts } = make({
        dumpPolicies: [policy()],
        dumpRows: rows,
        dbArtifacts: rows,
        dbPolicy: policy(),
        newestDbArtifact: rows[0],
        selfPruningEngines: [],
        engineKeys: (_a: string, ref: string) => [ref],
      });

      await sweeper.sweep();

      expect(deletedArtifacts).toEqual([]);
    });

    it('deletes the dumps older than the window, oldest first', async () => {
      const rows = [dump('new', 1), dump('old', 9), dump('older', 12)];
      const { sweeper, deletedArtifacts } = make({
        dumpPolicies: [policy()],
        dumpRows: rows,
        dbPolicy: policy(),
        newestDbArtifact: rows[0],
        selfPruningEngines: [],
        engineKeys: (_a: string, ref: string) => [ref],
      });

      await sweeper.sweep();

      expect(deletedArtifacts).toEqual(['older', 'old']);
    });

    it('never deletes the last dump, however old', async () => {
      const rows = [dump('only', 90)];
      const { sweeper, deletedArtifacts } = make({
        dumpPolicies: [policy()],
        dumpRows: rows,
        dbPolicy: policy(),
        newestDbArtifact: rows[0],
        selfPruningEngines: [],
        engineKeys: (_a: string, ref: string) => [ref],
      });

      await sweeper.sweep();

      expect(deletedArtifacts).toEqual([]);
    });

    it('caps the window at retentionMaxCopies when one is set', async () => {
      const rows = [dump('a', 1), dump('b', 2), dump('c', 3)];
      const { sweeper, deletedArtifacts } = make({
        dumpPolicies: [policy({ retentionMaxCopies: 2 })],
        dumpRows: rows,
        dbPolicy: policy({ retentionMaxCopies: 2 }),
        newestDbArtifact: rows[0],
        selfPruningEngines: [],
        engineKeys: (_a: string, ref: string) => [ref],
      });

      await sweeper.sweep();

      expect(deletedArtifacts).toEqual(['c']);
    });
  });

  describe('the last backup of a temporary instance', () => {
    const last = (over: Partial<any> = {}) =>
      artifact({
        id: 'last',
        engineClass: BackupEngineClass.DATABASE,
        engine: 'postgres-dump',
        manifestSummary: { kind: 'last-backup' },
        ...over,
      });

    it('goes at its end although it is the only one, and only through its own way', async () => {
      const w = make({
        lastBackups: [last()],
        siblings: 1,
        newestDbArtifact: { id: 'last' },
      });
      await w.sweeper.sweep();
      expect(w.erased).toEqual(['last']);
      expect(w.deletedArtifacts).toEqual([]);
      expect(w.deleteObjects).not.toHaveBeenCalled();
    });

    it('takes no turn of the others, however many are past their end', async () => {
      const w = make();
      await w.sweeper.sweep();
      const [{ where }] = w.artifactRepo.find.mock.calls[0];
      expect(matches(artifact({ expiresAt: new Date(0) }), where)).toBe(true);
      expect(matches(last({ expiresAt: new Date(0) }), where)).toBe(false);
    });

    it('stays while a restore reads it, or its storage does not answer', async () => {
      const read = make({ lastBackups: [last()], inFlightRestores: 1 });
      await read.sweeper.sweep();
      expect(read.erased).toEqual([]);
      const away = make({
        lastBackups: [last(), last({ id: 'other' })],
        eraseFails: true,
      });
      await away.sweeper.sweep();
      expect(away.erased).toEqual(['last', 'other']);
      expect(away.deletedArtifacts).toEqual([]);
    });

    it('protects no other backup less: the newest base of each stays, whatever else is there', async () => {
      const base = artifact({
        id: 'base',
        engineClass: BackupEngineClass.DATABASE,
        engine: 'postgres-dump',
        manifestSummary: {},
      });
      const w = make({
        expired: [base],
        newestDbArtifact: base,
        lastBackups: [last()],
        selfPruningEngines: [],
        engineKeys: () => ['k'],
      });
      await w.sweeper.sweep();
      expect(w.deletedArtifacts).toEqual([]);
      expect(w.erased).toEqual(['last']);
    });

    it('is not counted among the copies that let another one go', async () => {
      const w = make({ expired: [artifact()], siblings: 5 });
      await w.sweeper.sweep();
      const asked = [
        ...w.artifactRepo.findOne.mock.calls,
        ...w.artifactRepo.count.mock.calls,
        ...w.artifactRepo.find.mock.calls.filter(
          ([q]: any[]) =>
            [q?.where].flat()[0]?.engineClass === BackupEngineClass.DATABASE,
        ),
      ].map(([q]: any[]) => q.where);
      const others = ([] as any[])
        .concat(...asked)
        .filter((w) => w.engineClass !== BackupEngineClass.PLATFORM);
      const rows = [
        { manifestSummary: { kind: 'last-backup' } },
        { manifestSummary: {} },
      ];
      expect(others.length).toBeGreaterThan(1);
      for (const { manifestSummary } of others.filter(
        (o) => o.engineClass === BackupEngineClass.DATABASE,
      )) {
        expect(rows.map((r) => matches(r, { manifestSummary }))).toEqual([
          false,
          true,
        ]);
      }
    });
  });

  it('does nothing when nothing has expired', async () => {
    const { sweeper, deletedArtifacts, deleteObjects } = make({ expired: [] });

    await sweeper.sweep();

    expect(deletedArtifacts).toEqual([]);
    expect(deleteObjects).not.toHaveBeenCalled();
  });
});
