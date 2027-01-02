// The Kubernetes client ships ESM and this project's jest transforms only
// `jose`; this service reaches it only through the engine registry, stubbed
// here, so nothing it defines is ever called.
jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  CoreV1Api: class {},
  Exec: class {},
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));

import { keepPlatformMetadata } from '../../applications/utils/platform-keys.util';
import {
  LoadedBeforeError,
  UnusableBackupError,
} from './continuous-backup-engine.interface';
import { isAwaited } from '../utils/ferretdb-source.util';
import { LoadNotSeenError } from './continuous-backup-engine.interface';
import { RebuildDataRestorer } from './rebuild-data-restorer.service';

/**
 * What this service decides is the difference between an application that comes
 * back with its data and one that comes back looking fine and empty.
 *
 * Every test is a way the second used to happen: a claim filled under a name
 * the workload does not ask for, a database restored as a pile of files, a
 * volume reported as protected by a copy nobody holds the credentials for.
 */
describe('RebuildDataRestorer', () => {
  const destination = {
    id: 'dest-1',
    name: 'scaleway',
    bucket: 'flui-backups',
    endpoint: 'https://s3.fr-par.scw.cloud',
    region: 'fr-par',
    accessKeyEncrypted: 'AK',
    secretKeyEncrypted: 'SK',
  } as never;

  function make(opts: {
    dbPolicy?: unknown;
    dbArtifact?: unknown;
    volumeArtifacts?: Record<string, unknown>;
    installed?: unknown;
    destination?: unknown;
    engine?: Record<string, unknown>;
  }) {
    const service = Object.create(
      RebuildDataRestorer.prototype,
    ) as RebuildDataRestorer;
    const r = service as unknown as Record<string, unknown>;
    r.logger = { log: jest.fn(), warn: jest.fn() };
    r.appRepo = {
      save: jest.fn(async (a: unknown) => a),
      findOne: async () => opts.installed ?? null,
      update: async (_where: unknown, change: object) =>
        Object.assign(opts.installed, change),
    };
    r.policyRepo = { findDbPolicyForApp: async () => opts.dbPolicy ?? null };
    r.artifactRepo = {
      findLatestDbArtifactForApp: async () => opts.dbArtifact ?? null,
      findLatestVolumeCopyForApp: async (_id: string, claim: string) =>
        (opts.volumeArtifacts ?? {})[claim] ?? null,
    };
    r.destRepo = {
      findById: async (id: string) =>
        opts.destination === undefined
          ? { ...(destination as object), id }
          : opts.destination,
    };
    r.encryption = { decrypt: (v: string) => `plain-${v}` };
    r.destinations = { decryptPassphrase: () => 'dest-passphrase' };
    r.engines = {
      all: () => [{ restoreEnvPrefix: 'FLUI_POSTGRES_' }],
      forEngine: () =>
        opts.engine ?? {
          restoreEnvPrefix: 'FLUI_POSTGRES_',
          buildRestoreEnv: () => ({
            FLUI_POSTGRES_RESTORE: '1',
            FLUI_POSTGRES_S3_SECRET: 'shh',
          }),
        },
    };
    return service;
  }

  const app = (over: Record<string, unknown> = {}) =>
    ({
      id: 'app-1',
      slug: 'linkding-7a6d82-h7ppt8',
      name: 'fixture-web',
      workloadKind: 'Deployment',
      env: [{ name: 'TZ', value: 'UTC' }],
      volumes: [{ name: 'data', mountPath: '/etc/linkding/data' }],
      companions: {},
      ...over,
    }) as never;

  const copy = (over: Record<string, unknown> = {}) => ({
    id: 'art-1',
    engineRef: 'export-1',
    manifestSummary: { sink: 's3-archive' },
    locations: [
      {
        role: 'primary',
        destinationId: 'dest-1',
        objectKeyPrefix: 'flui/cl-1/linkding/20260905120000-abc',
      },
    ],
    ...over,
  });

  describe('a base backup from another major version', () => {
    const service = () =>
      make({
        dbPolicy: { id: 'pol-1', engine: 'postgres' },
        dbArtifact: {
          id: 'art-db',
          engineRef: 'base-1',
          engineVersion: '16.4',
          manifestSummary: {},
          locations: [{ role: 'primary', destinationId: 'dest-1' }],
        },
      });
    const database = (imageRef: string) =>
      app({ kind: 'DATABASE', volumes: [], imageRef });

    it('is refused before the database boots on it, and shown by the plan', async () => {
      const newer = database('ghcr.io/flui-cloud/flui-postgres:17-dev');
      await expect(service().restoreInto(newer, {} as never)).rejects.toThrow(
        /version 16/,
      );
      const [planned] = await service().preview(newer);
      expect(planned).toMatchObject({
        kind: 'empty',
        why: expect.stringContaining('version 16'),
      });
    });

    it('is restored when the versions match or cannot be compared', async () => {
      for (const image of ['postgres:16-alpine', 'acme/our-database:2024']) {
        const [outcome] = await service().restoreInto(
          database(image),
          {} as never,
        );
        expect(outcome.kind).toBe('database');
      }
    });
  });

  describe('the claim it fills', () => {
    it('is the one a Deployment will ask for', async () => {
      // The ledger records the live PVC's name, and the workload asks for
      // `<slug>-<volume>`. Looking one up under the other finds nothing and
      // reports the volume as never copied.
      const seen: string[] = [];
      const service = make({});
      (
        service as unknown as Record<string, Record<string, unknown>>
      ).artifactRepo.findLatestVolumeCopyForApp = async (
        _id: string,
        claim: string,
      ) => {
        seen.push(claim);
        return null;
      };

      await service.restoreInto(app(), {} as never);
      expect(seen).toEqual(['linkding-7a6d82-h7ppt8-data']);
    });

    it('is the first replica’s claim for a StatefulSet', async () => {
      const seen: string[] = [];
      const service = make({});
      (
        service as unknown as Record<string, Record<string, unknown>>
      ).artifactRepo.findLatestVolumeCopyForApp = async (
        _id: string,
        claim: string,
      ) => {
        seen.push(claim);
        return null;
      };

      await service.restoreInto(
        app({ workloadKind: 'StatefulSet' }),
        {} as never,
      );
      expect(seen).toEqual(['data-linkding-7a6d82-h7ppt8-0']);
    });

    it('follows a volume swap rather than the generated name', async () => {
      const seen: string[] = [];
      const service = make({});
      (
        service as unknown as Record<string, Record<string, unknown>>
      ).artifactRepo.findLatestVolumeCopyForApp = async (
        _id: string,
        claim: string,
      ) => {
        seen.push(claim);
        return null;
      };

      await service.restoreInto(
        app({
          volumes: [
            {
              name: 'data',
              mountPath: '/d',
              claimNameOverride: 'data-restored-20260101',
            },
          ],
        }),
        {} as never,
      );
      expect(seen).toEqual(['data-restored-20260101']);
    });
  });

  describe('what it refuses to restore as files', () => {
    it('will not put a database data directory back as a file copy', async () => {
      // The copy's own preflight saw a data directory on the volume. Restoring
      // one file by file produces a server that does not start, and it is
      // reported as protection until somebody tries.
      const service = make({
        volumeArtifacts: {
          'linkding-7a6d82-h7ppt8-data': copy({
            manifestSummary: {
              sink: 's3-archive',
              dataDirectoryDetected: 'postgres',
            },
          }),
        },
      });

      const [outcome] = await service.restoreInto(app(), {} as never);
      expect(outcome.kind).toBe('empty');
      expect((outcome as { why: string }).why).toMatch(
        /a file copy of one does not restore/,
      );
    });

    it('says the engine handled it when the database is under continuous backup', async () => {
      const service = make({
        dbPolicy: { id: 'pol-1', engine: 'postgres' },
        dbArtifact: { id: 'art-db', engineRef: 'base-1', locations: [] },
        volumeArtifacts: {
          'linkding-7a6d82-h7ppt8-data': copy({
            manifestSummary: {
              sink: 's3-archive',
              dataDirectoryDetected: 'postgres',
            },
          }),
        },
      });

      const outcomes = await service.restoreInto(app(), {} as never);
      const volume = outcomes.find((o) => o.what === 'data');
      expect((volume as { why: string }).why).toMatch(/through its engine/);
    });
  });

  describe('what it restores as files because the copy is whole', () => {
    it.each([
      ['redis', 'redis-bgsave'],
      ['valkey', 'valkey-bgsave'],
    ])(
      'puts back a %s copy taken through its save hook',
      async (engine, hook) => {
        // The hook made the engine write a whole snapshot and rename it into
        // place before the copy read it; skipping it brought the cache back empty.
        const service = make({
          volumeArtifacts: {
            'linkding-7a6d82-h7ppt8-data': copy({
              manifestSummary: {
                sink: 's3-archive',
                quiesce: 'engine-hook',
                dataDirectoryDetected: engine,
                hook,
              },
            }),
          },
        });

        const [outcome] = await service.restoreInto(app(), {} as never);
        expect(outcome.kind).toBe('volume');
      },
    );

    it('puts back a SQLite copy read through its online backup', async () => {
      const service = make({
        volumeArtifacts: {
          'linkding-7a6d82-h7ppt8-data': copy({
            manifestSummary: {
              sink: 's3-archive',
              quiesce: 'sqlite-snapshot',
              dataDirectoryDetected: 'sqlite',
              hook: 'sqlite-online-backup',
            },
          }),
        },
      });

      const [outcome] = await service.restoreInto(app(), {} as never);
      expect(outcome.kind).toBe('volume');
    });

    it('still refuses a copy taken live at the person’s own risk', async () => {
      const service = make({
        volumeArtifacts: {
          'linkding-7a6d82-h7ppt8-data': copy({
            manifestSummary: {
              sink: 's3-archive',
              quiesce: 'none',
              dataDirectoryDetected: 'mongodb',
              acknowledgedInconsistent: true,
            },
          }),
        },
      });

      const [outcome] = await service.restoreInto(app(), {} as never);
      expect(outcome.kind).toBe('empty');
    });

    it('leaves a database to its engine even when its copy was taken at rest', async () => {
      const service = make({
        dbPolicy: { id: 'pol-1', engine: 'postgres' },
        dbArtifact: {
          id: 'art-db',
          engineRef: 'base-1',
          locations: [{ role: 'primary', destinationId: 'dest-1' }],
        },
        volumeArtifacts: {
          'linkding-7a6d82-h7ppt8-data': copy({
            manifestSummary: {
              sink: 's3-archive',
              quiesce: 'writers-stopped',
              dataDirectoryDetected: 'postgres',
            },
          }),
        },
      });

      const outcomes = await service.restoreInto(app(), {} as never);
      const volume = outcomes.find((o) => o.what === 'data');
      expect(volume?.kind).toBe('empty');
    });
  });

  describe('a database protected by dumps', () => {
    const dumpArtifact = {
      id: 'art-dump',
      engine: 'postgres-dump',
      engineRef: '20260930T030000Z',
      engineVersion: '17.2',
      locations: [{ role: 'primary', destinationId: 'dest-1' }],
    };
    const dumpEngine = (
      load = jest.fn(async () => ({ tables: 1, left: 'Not all of it.' })),
    ) => ({
      engine: 'postgres-dump',
      pointInTime: false,
      restoreEnvPrefix: 'FLUI_DUMP_',
      buildRestoreEnv: () => ({}),
      loadIntoRestored: load,
    });

    it('says so when the loaded dump held no tables', async () => {
      const service = make({
        dbPolicy: { id: 'pol-1', engine: 'postgres-dump' },
        dbArtifact: dumpArtifact,
        engine: {
          ...dumpEngine(),
          loadIntoRestored: async () => ({ tables: 0 }),
        } as never,
      });
      expect(await service.loadDump('app-1')).toContain('no tables');
    });

    it('says the dump is loaded after the deploy, and writes nothing for boot', async () => {
      const service = make({
        dbPolicy: { id: 'pol-1', engine: 'postgres-dump' },
        dbArtifact: dumpArtifact,
        engine: dumpEngine(),
      });
      const target = app({ volumes: [] });

      const [outcome] = await service.restoreInto(target, {} as never);

      expect(outcome).toEqual({
        kind: 'database',
        what: 'database',
        from: 'the dump 20260930T030000Z, loaded once the database is running',
      });
      expect((target as { env: unknown[] }).env).toEqual([
        { name: 'TZ', value: 'UTC' },
      ]);
    });

    it('loads the newest dump into the rebuilt database', async () => {
      const load = jest.fn(async () => ({ tables: 1, left: 'Not all of it.' }));
      const service = make({
        dbPolicy: { id: 'pol-1', engine: 'postgres-dump' },
        dbArtifact: dumpArtifact,
        engine: dumpEngine(load),
      });

      const note = await service.loadDump('app-1');

      expect(load).toHaveBeenCalledWith('app-1', {
        sourceAppId: 'app-1',
        engineRef: '20260930T030000Z',
        engineVersion: '17.2',
        destination,
      });
      expect(note).toMatch(/loaded the dump 20260930T030000Z/);
    });

    describe('of the database behind FerretDB', () => {
      const EARLIER = '2026-12-01T03:00:00Z';
      const LATER = '2026-12-02T03:00:00Z';
      /** What Flui writes of a copy made with `--pause`, and of a stopped database. */
      const PAUSED = { quiesce: 'writers-stopped', writersAtStart: 1 };
      const STOPPED = { quiesce: 'none', writersAtStart: 0 };
      const NAMED = {
        format: 'documents',
        contents: { database: 'postgres', tables: 2, documents: 9 },
      };
      const NAMELESS = { contents: { database: 'postgres', tables: 31 } };
      const CLAIM = 'linkding-7a6d82-h7ppt8-data';
      const load = jest.fn(async () => ({ tables: 2 }));
      beforeEach(() => load.mockClear());

      const installed = (over = {}) =>
        app({
          imageRef: 'ghcr.io/flui-cloud/postgres-documentdb:17',
          ...over,
        }) as unknown as {
          env: { name: string }[];
          metadata?: Record<string, unknown>;
        };
      const dumpOf = (at: string, summary?: object, over = {}) => ({
        ...dumpArtifact,
        createdAt: new Date(at),
        manifestSummary: summary,
        ...over,
      });
      const copyOf = (at: string, facts: object, over = {}) =>
        copy({
          createdAt: new Date(at),
          manifestSummary: { sink: 's3-archive', ...facts },
          ...over,
        });
      const rebuild = (given: {
        dump?: unknown;
        volume?: unknown;
        others?: Record<string, unknown>;
        row?: ReturnType<typeof installed>;
        engine?: object;
        dbPolicy?: unknown;
        destination?: unknown;
      }) => {
        const row = given.row ?? installed();
        const service = make({
          dbPolicy: { id: 'pol-1', engine: 'postgres-dump' },
          dbArtifact: given.dump,
          volumeArtifacts: { [CLAIM]: given.volume, ...given.others },
          installed: row,
          ...(given.destination === undefined
            ? {}
            : { destination: given.destination }),
          ...('dbPolicy' in given ? { dbPolicy: given.dbPolicy } : {}),
          engine: { ...dumpEngine(load as never), ...given.engine },
        });
        const repo = (service as unknown as { artifactRepo: object })
          .artifactRepo;
        Object.assign(repo, {
          listDbArtifactsForApp: async () => (given.dump ? [given.dump] : []),
        });
        return { service, row, repo };
      };
      const isVolumeFilled = (row: ReturnType<typeof installed>) =>
        row.env.some(({ name }) => name.startsWith('RCLONE_CONFIG_FLUI_'));

      describe.each([
        ['with --pause', PAUSED],
        ['of a stopped database', STOPPED],
      ])('and a copy of its volume made %s', (_how, facts) => {
        it('takes the dump when it is the newer, and leaves the volume empty', async () => {
          const { service, row } = rebuild({
            dump: dumpOf(LATER, NAMED),
            volume: copyOf(EARLIER, facts),
          });
          const said = await service.preview(row as never);
          expect(said).toEqual([
            expect.objectContaining({ kind: 'database' }),
            expect.objectContaining({
              kind: 'empty',
              what: 'data',
              why: expect.stringMatching(
                /dump.*copy of its volume.*2026-12-01/s,
              ),
            }),
          ]);
          expect(await service.restoreInto(row as never, {} as never)).toEqual(
            said,
          );
          expect(isVolumeFilled(row)).toBe(false);
          expect(await service.loadDump('app-1')).toMatch(/loaded the dump/);
          expect(load).toHaveBeenCalledTimes(1);
        });

        it('takes the volume when it is the newer, and loads no dump', async () => {
          const { service, row } = rebuild({
            dump: dumpOf(EARLIER, NAMED),
            volume: copyOf(LATER, facts),
          });
          const said = await service.preview(row as never);
          expect(said).toEqual([
            expect.objectContaining({
              kind: 'volume',
              what: 'data',
              from: expect.stringMatching(/the dump .*2026-12-01.*is not used/),
            }),
          ]);
          expect(await service.restoreInto(row as never, {} as never)).toEqual(
            said,
          );
          expect(isVolumeFilled(row)).toBe(true);
          expect(await service.loadDump('app-1')).toMatch(
            /came back from the copy of its volume; the dump .*2026-12-01/,
          );
          expect(load).not.toHaveBeenCalled();
        });

        it('takes the volume when the dump has no names', async () => {
          const { service, row } = rebuild({
            dump: dumpOf(LATER, NAMELESS),
            volume: copyOf(EARLIER, facts),
          });
          expect(await service.restoreInto(row as never, {} as never)).toEqual([
            expect.objectContaining({ kind: 'volume', what: 'data' }),
          ]);
          expect(await service.loadDump('app-1')).toMatch(
            /not used, because it does not hold the names of its collections/,
          );
          expect(load).not.toHaveBeenCalled();
        });
      });

      it.each<[string, object]>([
        ['has no credentials', { locations: [] }],
        [
          'is no longer in its bucket',
          {
            locations: [
              { role: 'primary', destinationId: 'dest-1', state: 'expired' },
            ],
          },
        ],
        ['does not say what it wrote', { engineRef: null }],
      ])('takes the older volume when the dump %s', async (_what, over) => {
        const { service, row } = rebuild({
          dump: dumpOf(LATER, NAMED, over),
          volume: copyOf(EARLIER, PAUSED),
        });
        expect(await service.restoreInto(row as never, {} as never)).toEqual([
          expect.objectContaining({ kind: 'volume' }),
        ]);
        expect(isVolumeFilled(row)).toBe(true);
        expect(await service.loadDump('app-1')).toMatch(
          /came back from the copy of its volume; the dump.* is not used, because it cannot be read/,
        );
      });

      it.each<[string, unknown]>([
        ['there is none', null],
        ['its credentials are gone', copyOf(LATER, PAUSED, { locations: [] })],
        [
          'it was taken while the database wrote',
          copyOf(LATER, {
            dataDirectoryDetected: 'postgres',
            quiesce: 'none',
            writersAtStart: 1,
          }),
        ],
      ])('takes the older dump when, of the volume, %s', async (_w, volume) => {
        const { service, row } = rebuild({
          dump: dumpOf(EARLIER, NAMED),
          volume,
        });
        const [database, data] = await service.restoreInto(
          row as never,
          {} as never,
        );
        expect([database.kind, data.kind]).toEqual(['database', 'empty']);
        expect(isVolumeFilled(row)).toBe(false);
        expect(await service.loadDump('app-1')).toMatch(/loaded the dump/);
      });

      it('takes the volume rather than a newer dump nothing is known of', async () => {
        const unknown = { source: { image: 'x' } };
        const both = rebuild({
          dump: dumpOf(LATER, unknown),
          volume: copyOf(EARLIER, PAUSED),
        });
        const [volume] = await both.service.preview(both.row as never);
        expect(volume.kind).toBe('volume');
        const alone = rebuild({ dump: dumpOf(LATER, unknown) });
        await alone.service.restoreInto(alone.row as never, {} as never);
        expect(await alone.service.loadDump('app-1')).toMatch(
          /loaded the dump/,
        );
      });

      it('loads what it said, also when a newer backup was made since', async () => {
        const chosen = dumpOf(LATER, NAMED);
        const { service, row, repo } = rebuild({
          dump: chosen,
          volume: copyOf(EARLIER, PAUSED),
        });
        await service.restoreInto(row as never, {} as never);
        const since = dumpOf('2099-12-03T03:00:00Z', NAMED, {
          id: 'art-empty',
          engineRef: 'of-the-empty-one',
        });
        Object.assign(repo, {
          findLatestDbArtifactForApp: async () => since,
          listDbArtifactsForApp: async () => [since, chosen],
        });
        expect(await service.loadDump('app-1')).toMatch(
          new RegExp(`loaded the dump ${dumpArtifact.engineRef}`),
        );
        const gone = {
          ...chosen,
          locations: [{ ...dumpArtifact.locations[0], state: 'missing' }],
        };
        const older = dumpOf('2026-11-30T03:00:00Z', NAMED, {
          id: 'art-older',
          engineRef: 'the-one-before',
        });
        for (const left of [
          [since, older],
          [since, gone, older],
        ]) {
          row.metadata = {
            'flui.rebuild.data': {
              from: 'dump',
              at: '2026-12-02T04:00:00Z',
              artifactId: 'art-dump',
            },
          };
          Object.assign(repo, { listDbArtifactsForApp: async () => left });
          expect(await service.loadDump('app-1')).toMatch(
            /loaded the dump of-the-empty-one.*chosen first could not be used/,
          );
          expect(row.metadata['flui.rebuild.data']).toMatchObject({
            artifactId: 'art-empty',
            loaded: true,
          });
        }
      });

      describe('and chosen again after a rebuild nobody knows to have ended', () => {
        const holding = (documents: number) => ({
          format: 'documents',
          contents: { database: 'postgres', tables: 1, documents },
        });
        const dumpAt = (at: string, documents: number, over = {}) =>
          dumpOf(at, holding(documents), {
            id: `of-${at.slice(0, 10)}`,
            engineRef: `ref-${at.slice(0, 10)}`,
            ...over,
          });
        const [NEWER, NEWEST] = [
          '2099-01-01T03:00:00Z',
          '2099-01-02T03:00:00Z',
        ];
        const old = dumpAt(EARLIER, 900_000);
        const choice = (row: ReturnType<typeof installed>) =>
          row.metadata['flui.rebuild.data'] as Record<string, unknown>;
        /** One rebuild chooses and is not heard of again; `later` is what there is when the next one begins. */
        const interrupted = async (
          first: { dump?: unknown; volume?: unknown },
          later: { dumps?: unknown[]; volume?: unknown },
        ) => {
          const made = rebuild(first);
          const again = (now: typeof later) => {
            Object.assign(made.repo, {
              listDbArtifactsForApp: async () => now.dumps ?? [],
              findLatestVolumeCopyForApp: async () => now.volume ?? null,
            });
            // Written before the next one chooses.
            made.row.metadata = {
              ...made.row.metadata,
              rebuild: { phase: 'repointed' },
            };
            return made.service.restoreInto(made.row as never, {} as never);
          };
          await made.service.restoreInto(made.row as never, {} as never);
          const at = choice(made.row).at;
          const said = JSON.stringify(await again(later));
          expect(said).not.toMatch(/did not bring/);
          return { ...made, at, said, again };
        };

        it('takes the newest dump of an application that went on well', async () => {
          const { service, row, said } = await interrupted(
            { dump: old },
            { dumps: [dumpAt(NEWEST, 950_000), old] },
          );
          expect(choice(row)).toMatchObject({
            artifactId: 'of-2099-01-02',
            kept: 'of-2026-12-01',
          });
          expect(said).not.toMatch(/cannot tell/);
          expect(await service.loadDump('app-1')).toContain('ref-2099-01-02');
        });

        it('says so when the newest holds fewer documents, and takes it all the same', async () => {
          const { row, said } = await interrupted(
            { dump: old },
            { dumps: [dumpAt(NEWEST, 5), dumpAt(NEWER, 6), old] },
          );
          expect(choice(row)).toMatchObject({ artifactId: 'of-2099-01-02' });
          expect(said).toMatch(
            /taken 2099-01-02 03:00 UTC, holds 5 documents while .*taken 2026-12-01 03:00 UTC, holds 900,000 documents: Flui cannot tell whether the earlier rebuild ended/,
          );
        });

        it('passes over one that holds no documents, and keeps the time of the first', async () => {
          const empty = dumpAt(NEWEST, 0);
          const { service, row, at, said, again } = await interrupted(
            { dump: old },
            { dumps: [empty, old] },
          );
          for (const text of [
            said,
            JSON.stringify(await again({ dumps: [empty, old] })),
          ]) {
            expect(text).toMatch(
              /ref-2099-01-02.* is not used, because it holds no documents/,
            );
            expect(choice(row)).toMatchObject({
              artifactId: 'of-2026-12-01',
              at,
            });
            expect(choice(row).kept).toBeUndefined();
          }
          expect(await service.loadDump('app-1')).toContain('ref-2026-12-01');
        });

        it('does not take a count that is not there for none', async () => {
          const { row } = await interrupted(
            { dump: old },
            {
              dumps: [
                dumpOf(NEWEST, { format: 'documents' }, { id: 'uncounted' }),
                old,
              ],
            },
          );
          expect(choice(row)).toMatchObject({ artifactId: 'uncounted' });
        });

        it('takes what there is when all of before has expired', async () => {
          const { service, row, said } = await interrupted(
            { dump: old },
            { dumps: [dumpAt(NEWEST, 0)] },
          );
          expect(choice(row)).toMatchObject({ artifactId: 'of-2099-01-02' });
          expect(said).toMatch(/holds no documents/);
          expect(await service.loadDump('app-1')).toContain('ref-2099-01-02');
          expect(choice(row)).toMatchObject({ loaded: true });
        });

        it('takes a volume rather than a dump without documents', async () => {
          const { row, said } = await interrupted(
            { dump: old },
            {
              dumps: [dumpAt(NEWEST, 0)],
              volume: copyOf(NEWER, PAUSED),
            },
          );
          expect(choice(row)).toMatchObject({ from: 'volume' });
          expect(said).toMatch(/what is in the copy that is used is not known/);
        });

        it('takes a dump with documents rather than a later volume nobody knows', async () => {
          const { row, said } = await interrupted(
            { volume: copyOf(EARLIER, PAUSED) },
            { dumps: [dumpAt(NEWER, 9)], volume: copyOf(NEWEST, PAUSED) },
          );
          expect(choice(row)).toMatchObject({ artifactId: 'of-2099-01-01' });
          expect(said).toMatch(
            /copy of its volume.* is not used, because what is in it is not known/,
          );
        });

        it('begins without anything to read, and takes what comes back meanwhile', async () => {
          const { service, row, repo, at } = await interrupted(
            { dump: old },
            {},
          );
          expect(choice(row)).toMatchObject({
            artifactId: 'of-2026-12-01',
            at,
          });
          Object.assign(repo, {
            listDbArtifactsForApp: async () => [dumpAt(NEWER, 3)],
          });
          expect(await service.loadDump('app-1')).toMatch(
            /loaded the dump ref-2099-01-01.*chosen first could not be used/,
          );
        });

        it('fails once when nothing is left to load, and then goes on', async () => {
          const { service, row } = await interrupted({ dump: old }, {});
          await expect(service.loadDump('app-1')).rejects.toThrow(
            /no other dump can be read, .*running empty: a dump that was chosen before is not used, because it is no longer among the backups that can be used\. Run the rebuild again to go on without it/,
          );
          expect(await service.loadDump('app-1')).toMatch(/running empty/);
          expect(choice(row).loaded).toBeUndefined();
        });

        it('keeps one dump of before, and none once it is loaded', async () => {
          const { service, row, again } = await interrupted(
            { dump: old },
            { dumps: [dumpAt(NEWER, 9), old] },
          );
          await again({ dumps: [dumpAt(NEWEST, 9), dumpAt(NEWER, 9), old] });
          expect(choice(row)).toMatchObject({
            artifactId: 'of-2099-01-02',
            kept: 'of-2099-01-01',
          });
          await again({ volume: copyOf(NEWEST, PAUSED) });
          expect(choice(row)).toMatchObject({
            from: 'volume',
            kept: 'of-2099-01-02',
          });
          await service.loadDump('app-1');
          expect(choice(row).kept).toBeUndefined();
        });

        it('takes the newest, whatever is in it, each time the one before ended', async () => {
          const { service, row, again } = await interrupted(
            { dump: old },
            { dumps: [old] },
          );
          for (const [at, documents] of [
            [NEWER, 4],
            [NEWEST, 0],
          ] as const) {
            await service.loadDump('app-1');
            const before = choice(row).at;
            const said = await again({ dumps: [dumpAt(at, documents), old] });
            expect(JSON.stringify(said)).not.toMatch(/cannot tell|not used/);
            expect(choice(row)).toEqual({
              from: 'dump',
              artifactId: `of-${at.slice(0, 10)}`,
              at: expect.any(String),
              ...(documents
                ? {}
                : { note: expect.stringMatching(/ holds no documents$/) }),
            });
            expect(choice(row).at >= before).toBe(true);
          }
        });

        it('knows it is loaded when only the database says so', async () => {
          const { service, row } = await interrupted(
            { dump: old },
            { dumps: [old] },
          );
          load.mockRejectedValueOnce(
            new LoadedBeforeError('held', 'ref-of-before'),
          );
          expect(await service.loadDump('app-1')).toMatch(
            /ref-of-before was already loaded/,
          );
          expect(choice(row)).toMatchObject({ loaded: true });
        });

        it('goes on with another when the one it chose cannot be loaded at all', async () => {
          const newest = dumpAt(NEWEST, 7);
          const { service } = await interrupted(
            { dump: old },
            { dumps: [newest, old] },
          );
          load.mockRejectedValueOnce(new Error('no answer'));
          await expect(service.loadDump('app-1')).rejects.toThrow(
            /ref-2099-01-02 could not .*What else can be read: the dump ref-2026-12-01[^.]*$/,
          );
          load.mockRejectedValueOnce(new UnusableBackupError('damaged'));
          await expect(service.loadDump('app-1')).rejects.toThrow(
            /ref-2099-01-02 could not .*Run the rebuild again to go on without this dump/,
          );
          expect(await service.loadDump('app-1')).toMatch(
            /loaded the dump ref-2026-12-01/,
          );
        });
      });

      describe('and given up', () => {
        const dumpAt = (day: string, documents?: number, over = {}) =>
          dumpOf(
            `${day}T03:00:00Z`,
            {
              format: 'documents',
              ...(documents === undefined
                ? {}
                : { contents: { database: 'postgres', tables: 1, documents } }),
            },
            { id: `of-${day}`, engineRef: `ref-${day}`, ...over },
          );
        const gone = (dump: ReturnType<typeof dumpAt>) => ({
          ...dump,
          locations: [{ ...dumpArtifact.locations[0], state: 'missing' }],
        });
        const old = dumpAt('2026-11-30', 800);
        const full = dumpAt('2026-12-01', 900);
        const empty = dumpAt('2099-01-01', 0);
        const damaged = () =>
          load.mockRejectedValueOnce(new UnusableBackupError('damaged'));

        const begin = async (dumps: unknown[], volume: unknown = null) => {
          const { service, row, repo } = rebuild({ dump: dumps[0] });
          const there = (now: unknown[], copied: unknown = null) =>
            Object.assign(repo, {
              listDbArtifactsForApp: async () => now,
              findLatestVolumeCopyForApp: async () => copied,
            });
          /** The next rebuild, as the plan says it first. */
          const next = async () => {
            const planned = await service.preview(row as never);
            row.metadata = {
              ...row.metadata,
              rebuild: { phase: 'repointed' },
            };
            const done = await service.restoreInto(row as never, {} as never);
            expect(done).toEqual(planned);
            return JSON.stringify(planned);
          };
          const run = async () => {
            const said = await service.loadDump('app-1');
            row.metadata = {
              ...row.metadata,
              rebuild: { phase: 'reconciled' },
            };
            return said;
          };
          const choice = () =>
            row.metadata['flui.rebuild.data'] as Record<string, unknown>;
          there(dumps, volume);
          await next();
          return { there, next, run, choice };
        };

        it('is still to be loaded after a rebuild that ended without it', async () => {
          const { there, next, run, choice } = await begin([full]);
          there([gone(full)]);
          await expect(run()).rejects.toThrow(/ref-2026-12-01, taken/);
          expect(await run()).toMatch(/running empty.*ref-2026-12-01/);
          expect(choice()).toMatchObject({ kept: 'of-2026-12-01' });
          expect(isAwaited({ 'flui.rebuild.data': choice() }, full.id)).toBe(
            true,
          );
          there([empty, full]);
          expect(await next()).toMatch(/because it holds no documents/);
          expect(choice()).toMatchObject({ artifactId: 'of-2026-12-01' });
        });

        it('gives way to a volume once it could not be loaded, also in later rebuilds', async () => {
          const volume = copyOf(EARLIER, PAUSED);
          const newest = dumpAt('2026-12-03', 9);
          const { next, run, choice } = await begin([newest], volume);
          damaged();
          await expect(run()).rejects.toThrow(/tried once more/);
          damaged();
          expect(await run()).toMatch(/can be loaded, .*running empty/);
          for (let times = 0; times < 2; times++) {
            expect(await next()).toMatch(
              /ref-2026-12-03, taken .* is not used, because it could not be loaded when it was tried/,
            );
            expect(choice()).toMatchObject({ from: 'volume' });
            await run();
          }
        });

        it('is tried again when there is nothing else', async () => {
          const { next, run, choice } = await begin([full]);
          damaged();
          await expect(run()).rejects.toThrow(/tried once more/);
          expect(await run()).toMatch(/loaded the dump ref-2026-12-01/);
          expect(choice()).toMatchObject({ loaded: true });

          const other = await begin([full]);
          damaged();
          await expect(other.run()).rejects.toThrow();
          damaged();
          await other.run();
          expect(await other.next()).toMatch(
            /ref-2026-12-01, .*is tried again because nothing better can be read/,
          );
          expect(await other.run()).toMatch(/loaded the dump ref-2026-12-01/);
          expect(await next()).toMatch(/is tried again/);
        });

        it('is tried again rather than one without documents, which is not the end', async () => {
          const { there, next, run, choice } = await begin([full]);
          damaged();
          await expect(run()).rejects.toThrow(/tried once more/);
          there([empty, full]);
          damaged();
          expect(await run()).toMatch(
            /loaded the dump ref-2099-01-01.*It holds no documents.*ref-2026-12-01/,
          );
          expect(choice()).toMatchObject({ kept: 'of-2026-12-01' });
          expect(choice().loaded).toBeUndefined();
          expect(await next()).toMatch(/ref-2026-12-01.*is tried again/);
        });

        it.each<[string, unknown[], string]>([
          ['an older one', [old], '2026-11-30'],
          ['nothing else but an empty one', [], '2099-01-01'],
        ])(
          'is named by the next rebuild, with %s',
          async (_what, more, used) => {
            const { there, next, run, choice } = await begin([full, ...more]);
            load.mockRejectedValueOnce(new Error('no answer'));
            await expect(run()).rejects.toThrow(/no answer/);
            there([empty, gone(full), ...more]);
            const said = await next();
            expect(choice()).toMatchObject({ artifactId: `of-${used}` });
            expect(said).toMatch(
              /ref-2026-12-01, taken 2026-12-01 03:00 UTC, is not used, because it cannot be read: it is no longer in its storage/,
            );
          },
        );

        it('fails once rather than end with one that holds no documents', async () => {
          const { there, run, choice } = await begin([full]);
          load.mockRejectedValueOnce(new Error('no answer'));
          await expect(run()).rejects.toThrow(/no answer/);
          there([empty, gone(full)]);
          await expect(run()).rejects.toThrow(
            /no other dump with documents.*ref-2026-12-01, taken .*no longer in its storage.*ref-2099-01-01.* which holds no documents\. Run the rebuild again/,
          );
          expect(await run()).toMatch(/loaded the dump ref-2099-01-01/);
          expect(choice()).toMatchObject({ kept: 'of-2026-12-01' });
          expect(choice().loaded).toBeUndefined();
        });

        it('is named first, and three at most', async () => {
          const { there, next, run } = await begin([full, old]);
          const lost = [5, 4, 3, 2].map((d) =>
            gone(dumpAt(`2099-01-0${d}`, 9)),
          );
          there([...lost, gone(full), old]);
          expect(await run()).toMatch(
            /chosen first could not be used: the dump ref-2026-12-01,.*ref-2099-01-05.*ref-2099-01-04.*2 other dumps are not used/,
          );
          there([...lost, gone(full), old]);
          expect(await next()).not.toMatch(/ref-2099-01-02/);
        });

        it('says that the one it uses holds no documents, whatever came before', async () => {
          const { service, row } = rebuild({ dump: empty });
          expect(JSON.stringify(await service.preview(row as never))).toMatch(
            /ref-2099-01-01.* holds no documents/,
          );
        });

        it('says what Flui cannot tell when it goes back to an old dump', async () => {
          const { there, next } = await begin([], copyOf(EARLIER, PAUSED));
          there([old], copyOf('2099-01-01T03:00:00Z', PAUSED));
          expect(await next()).toMatch(
            /copy of its volume.* what is in it is not known: Flui cannot tell whether the earlier rebuild ended/,
          );
        });
      });

      it('names the other one when the dump it chose does not load', async () => {
        const { service, row } = rebuild({
          dump: dumpOf(LATER, NAMED),
          volume: copyOf(EARLIER, PAUSED),
        });
        await service.restoreInto(row as never, {} as never);
        load.mockRejectedValueOnce(new Error('It is no longer in its storage'));
        await expect(service.loadDump('app-1')).rejects.toThrow(
          /no longer in its storage\. What else can be read: the copy of its volume.*2026-12-01/,
        );
      });

      it('keeps what it chose where nobody else can write', async () => {
        const { service, row } = rebuild({ dump: dumpOf(LATER, NAMED) });
        await service.restoreInto(row as never, {} as never);
        expect(keepPlatformMetadata(row.metadata, { mine: 1 })).toEqual({
          mine: 1,
          'flui.rebuild.data': {
            from: 'dump',
            artifactId: 'art-dump',
            at: expect.any(String),
          },
        });
      });

      it('fills its data first, whatever other volume has a copy elsewhere', async () => {
        const row = installed({
          volumes: [
            { name: 'files', mountPath: '/files' },
            { name: 'data', mountPath: '/var/lib/postgresql/data' },
          ],
        });
        const { service, repo } = rebuild({
          dump: dumpOf(EARLIER, NAMED),
          row,
          volume: copyOf(LATER, PAUSED),
          others: {
            'linkding-7a6d82-h7ppt8-files': copyOf(LATER, STOPPED, {
              locations: [
                {
                  role: 'primary',
                  destinationId: 'dest-2',
                  objectKeyPrefix: 'elsewhere',
                },
              ],
            }),
          },
        });
        expect(repo).toBeDefined();
        const said = await service.restoreInto(row as never, {} as never);
        expect(said.find(({ what }) => what === 'data')?.kind).toBe('volume');
        expect(await service.loadDump('app-1')).toMatch(/came back from/);
      });

      it('needs no policy to come back', async () => {
        const { service, row } = rebuild({
          dbPolicy: null,
          dump: dumpOf(LATER, NAMED),
        });
        const [database] = await service.restoreInto(row as never, {} as never);
        expect(database.kind).toBe('database');
        expect(await service.loadDump('app-1')).toMatch(/loaded the dump/);
      });

      it.each<[string, unknown]>([
        ['none', null],
        [
          'one taken while it wrote',
          copyOf(LATER, {
            dataDirectoryDetected: 'postgres',
            quiesce: 'none',
            writersAtStart: 1,
          }),
        ],
      ])(
        'is refused with the reason, and its dump not tried, with no names and no copy that serves (%s)',
        async (_what, volume) => {
          const { service, row } = rebuild({
            dump: dumpOf(EARLIER, NAMELESS),
            volume,
          });
          const [database, data] = await service.restoreInto(
            row as never,
            {} as never,
          );
          expect(database).toMatchObject({
            kind: 'empty',
            what: 'database',
            why: expect.stringContaining('names of its collections'),
          });
          expect(data.kind).toBe('empty');
          await expect(service.loadDump('app-1')).rejects.toThrow(
            /FerretDB does not hold the names of its collections, .* running empty/,
          );
          expect(load).not.toHaveBeenCalled();
        },
      );

      it('leaves a sign of the load, and does not load again after a crash', async () => {
        const first = rebuild({ dump: dumpOf(LATER, NAMED) });
        await first.service.loadDump('app-1');
        expect(load).toHaveBeenCalledWith(
          'app-1',
          expect.objectContaining({ leaveSign: true }),
        );
        load.mockClear();
        const loadedAlready = jest.fn(async () => ({ tables: 2 }));
        const second = rebuild({
          dump: dumpOf(LATER, NAMED),
          engine: { loadedAlready },
        });
        expect(await second.service.loadDump('app-1')).toMatch(
          /loaded the dump/,
        );
        expect(loadedAlready).toHaveBeenCalledWith(
          'app-1',
          dumpArtifact.engineRef,
        );
        expect(load).not.toHaveBeenCalled();
      });
    });

    it('says the database is running without it when the load fails', async () => {
      const service = make({
        dbPolicy: { id: 'pol-1', engine: 'postgres-dump' },
        dbArtifact: dumpArtifact,
        engine: dumpEngine(
          jest.fn(async () => {
            throw new Error('pg_restore: connection refused');
          }),
        ),
      });

      await expect(service.loadDump('app-1')).rejects.toThrow(
        /could not be loaded, so the database is running without it: pg_restore: connection refused/,
      );
    });

    it('has nothing to load for an engine that restores at boot', async () => {
      const service = make({
        dbPolicy: { id: 'pol-1', engine: 'postgres' },
        dbArtifact: { id: 'art-db', engineRef: 'base-1', locations: [] },
      });

      expect(await service.loadDump('app-1')).toBeNull();
    });

    it('has nothing to load without a policy or a dump', async () => {
      expect(await make({}).loadDump('app-1')).toBeNull();
      expect(
        await make({
          dbPolicy: { id: 'pol-1', engine: 'postgres-dump' },
          dbArtifact: null,
          engine: dumpEngine(),
        }).loadDump('app-1'),
      ).toBeNull();
    });
  });

  describe('a database with a backup of its own and a copy of its volume', () => {
    const EARLIER = '2026-12-01T03:00:00Z';
    const LATER = '2026-12-02T03:00:00Z';
    /** What Flui writes of a copy made with `--pause`, and of a stopped database. */
    const PAUSED = { quiesce: 'writers-stopped', writersAtStart: 1 };
    const STOPPED = { quiesce: 'none', writersAtStart: 0 };
    const WRITING = { quiesce: 'none', writersAtStart: 1 };
    const AT_REST: [string, object][] = [
      ['paused', PAUSED],
      ['stopped', STOPPED],
    ];
    const CLAIM = 'linkding-7a6d82-h7ppt8-data';
    const load = jest.fn(async () => ({ tables: 2 }));
    beforeEach(() => load.mockClear());

    const ENGINES = {
      PostgreSQL: {
        dump: 'postgres-dump',
        continuous: 'postgres',
        prefix: 'FLUI_PG_',
        row: {
          imageRef: 'ghcr.io/flui-cloud/flui-postgres:17',
          env: [{ name: 'PGDATA', value: '/var/lib/postgresql/data/pgdata' }],
          volumes: [{ name: 'data', mountPath: '/var/lib/postgresql/data' }],
        },
      },
      'PostgreSQL inside an application': {
        dump: 'postgres-dump',
        continuous: 'postgres',
        prefix: 'FLUI_PG_',
        row: {
          imageRef: 'docker.io/library/postgres:16-alpine',
          volumes: [
            { name: 'files', mountPath: '/files' },
            { name: 'data', mountPath: '/var/lib/postgresql/data' },
          ],
        },
      },
      MariaDB: {
        dump: 'mariadb-dump',
        continuous: 'mariadb',
        prefix: 'FLUI_MARIADB_',
        row: {
          imageRef: 'docker.io/library/mariadb:12.3-noble',
          volumes: [
            { name: 'files', mountPath: '/files' },
            { name: 'data', mountPath: '/var/lib/mysql' },
          ],
        },
      },
    };
    type Row = {
      env: { name: string }[];
      companions: { initContainers?: { name: string }[] };
      metadata?: Record<string, unknown>;
    };
    const copyOf = (at: string, facts: object, over = {}) => ({
      ...copy({
        manifestSummary: { sink: 's3-archive', ...facts },
        ...over,
      }),
      createdAt: new Date(at),
    });
    const given = (
      engine: keyof typeof ENGINES,
      kind: 'dump' | 'continuous',
      backup: string | object | null,
      volume: unknown,
      over: {
        row?: object;
        destination?: unknown;
        others?: Record<string, unknown>;
      } = {},
    ) => {
      const { prefix, row: shape, ...names } = ENGINES[engine];
      const row = app({ ...shape, ...over.row }) as unknown as Row;
      const artifact = backup && {
        id: 'art-db',
        engine: names[kind],
        engineRef: 'backup-1',
        manifestSummary: {},
        locations: [{ role: 'primary', destinationId: 'dest-1' }],
        ...(typeof backup === 'string'
          ? { createdAt: new Date(backup) }
          : backup),
      };
      const service = make({
        dbPolicy: { id: 'pol-1', engine: names[kind] },
        dbArtifact: artifact,
        volumeArtifacts: { [CLAIM]: volume, ...over.others },
        installed: row,
        ...('destination' in over ? { destination: over.destination } : {}),
        engine: {
          engine: names[kind],
          restoreEnvPrefix: prefix,
          buildRestoreEnv: () => ({ [`${prefix}RESTORE`]: '1' }),
          ...(kind === 'dump'
            ? { pointInTime: false, loadIntoRestored: load }
            : {}),
        },
      });
      const repo = (service as unknown as { artifactRepo: object })
        .artifactRepo;
      Object.assign(repo, {
        listDbArtifactsForApp: async () => (artifact ? [artifact] : []),
      });
      return { service, row, repo, prefix };
    };
    const filled = (row: Row) =>
      (row.companions.initContainers ?? []).map(({ name }) => name);
    const isRecovering = (row: Row, prefix: string) =>
      row.env.some(({ name }) => name === `${prefix}RESTORE`);

    describe.each(Object.keys(ENGINES) as (keyof typeof ENGINES)[])(
      '%s',
      (engine) => {
        it.each(AT_REST)(
          'takes the dump when it is the newer, and leaves the volume of a %s one alone',
          async (_what, facts) => {
            const { service, row } = given(
              engine,
              'dump',
              LATER,
              copyOf(EARLIER, facts),
            );
            const planned = await service.preview(row as never);
            const done = await service.restoreInto(row as never, {} as never);
            expect(done).toEqual(planned);
            expect(done[0]).toMatchObject({ kind: 'database' });
            expect(done.find(({ what }) => what === 'data')).toMatchObject({
              kind: 'empty',
              why: expect.stringContaining(
                'the copy of its volume, taken 2026-12-01 03:00 UTC, is not used',
              ),
            });
            expect(filled(row)).toEqual([]);
            expect(await service.loadDump('app-1')).toMatch(/loaded the dump/);
          },
        );

        it.each(AT_REST)(
          'takes the copy of a %s one when it is the newer, and loads no dump over it',
          async (_what, facts) => {
            const { service, row } = given(
              engine,
              'dump',
              EARLIER,
              copyOf(LATER, facts),
            );
            const planned = await service.preview(row as never);
            expect(row.metadata).toBeUndefined();
            const done = await service.restoreInto(row as never, {} as never);
            expect(done).toEqual(planned);
            expect(done.some(({ kind }) => kind === 'database')).toBe(false);
            expect(done.find(({ what }) => what === 'data')).toMatchObject({
              kind: 'volume',
              from: expect.stringContaining(
                'the dump backup-1, taken 2026-12-01 03:00 UTC, is not used',
              ),
            });
            expect(filled(row)).toEqual(['flui-restore-data']);
            expect(await service.loadDump('app-1')).toMatch(
              /came back from the copy of its volume, taken 2026-12-02 03:00 UTC.*backup-1.* is not used/,
            );
            expect(load).not.toHaveBeenCalled();
          },
        );

        it.each(AT_REST)(
          'takes the continuous backup, whatever the date of the copy of a %s one',
          async (_what, facts) => {
            const { service, row, prefix } = given(
              engine,
              'continuous',
              EARLIER,
              copyOf(LATER, facts),
            );
            const done = await service.restoreInto(row as never, {} as never);
            expect(done[0]).toMatchObject({ kind: 'database' });
            expect(done.find(({ what }) => what === 'data')).toMatchObject({
              kind: 'empty',
              why: expect.stringContaining('taken 2026-12-02 03:00 UTC'),
            });
            expect(filled(row)).toEqual([]);
            expect(isRecovering(row, prefix)).toBe(true);
            expect(await service.loadDump('app-1')).toBeNull();
          },
        );
      },
    );

    it('takes the dump rather than a newer copy nobody knows to be whole', async () => {
      const { service, row } = given(
        'PostgreSQL',
        'dump',
        EARLIER,
        copyOf(LATER, WRITING),
      );
      const done = await service.restoreInto(row as never, {} as never);
      expect(done[0].kind).toBe('database');
      expect(done[1]).toMatchObject({
        kind: 'empty',
        why: expect.stringContaining(
          'does not know whether that copy holds the whole database',
        ),
      });
      expect(filled(row)).toEqual([]);
    });

    it.each<[string, 'dump' | 'continuous', object | null, unknown, RegExp]>([
      ['there is none yet', 'continuous', null, undefined, /no base backup/],
      [
        'it is no longer in its storage',
        'continuous',
        {
          locations: [
            { role: 'primary', destinationId: 'dest-1', state: 'missing' },
          ],
        },
        undefined,
        /no longer in the bucket/,
      ],
      [
        'it does not say where it was written',
        'dump',
        { engineRef: null },
        undefined,
        /does not name the object/,
      ],
      [
        'its storage cannot be opened',
        'dump',
        { locations: [] },
        undefined,
        /no destination Flui holds credentials/,
      ],
    ])(
      'comes back from the copy, and says so, when its own backup is of no use: %s',
      async (_what, kind, backup, _none, why) => {
        const { service, row, prefix } = given(
          'PostgreSQL',
          kind,
          backup,
          copyOf(EARLIER, PAUSED),
        );
        const planned = await service.preview(row as never);
        const done = await service.restoreInto(row as never, {} as never);
        expect(done).toEqual(planned);
        expect(done).toEqual([
          {
            kind: 'volume',
            what: 'data',
            from: expect.stringMatching(why),
          },
        ]);
        expect(isRecovering(row, prefix)).toBe(false);
        expect(await service.loadDump('app-1')).toMatch(why);
        expect(load).not.toHaveBeenCalled();
      },
    );

    it('fills the volume from a copy that says which database it holds, when nothing else can', async () => {
      const { service, row } = given(
        'PostgreSQL',
        'continuous',
        null,
        copyOf(EARLIER, { ...PAUSED, dataDirectoryDetected: 'postgres' }),
      );
      const done = await service.restoreInto(row as never, {} as never);
      expect(done).toMatchObject([{ kind: 'volume', what: 'data' }]);
      expect(filled(row)).toEqual(['flui-restore-data']);
    });

    it('is still refused on a backup of another version, and the plan names the copy', async () => {
      const { service, row } = given(
        'PostgreSQL',
        'continuous',
        { engineVersion: '16.4', createdAt: new Date(EARLIER) },
        copyOf(LATER, PAUSED),
      );
      const planned = await service.preview(row as never);
      expect(planned).toMatchObject([
        { kind: 'empty', what: 'database' },
        {
          kind: 'empty',
          what: 'data',
          why: expect.stringContaining('taken 2026-12-02 03:00 UTC'),
        },
      ]);
      await expect(
        service.restoreInto(row as never, {} as never),
      ).rejects.toThrow(/version 16/);
      expect(filled(row)).toEqual([]);
    });

    it('does not trust a copy of the volume a highly available one no longer writes to', async () => {
      const { service, row } = given(
        'PostgreSQL',
        'dump',
        EARLIER,
        copyOf(LATER, STOPPED),
        { row: { databaseHa: { state: 'active' } } },
      );
      const done = await service.restoreInto(row as never, {} as never);
      expect(done[0].kind).toBe('database');
      expect(filled(row)).toEqual([]);
    });

    it('brings back the other volumes of the application either way', async () => {
      for (const [dump, volume] of [
        [LATER, EARLIER],
        [EARLIER, LATER],
      ]) {
        const { service, row } = given(
          'MariaDB',
          'dump',
          dump,
          copyOf(volume, PAUSED),
          { others: { 'linkding-7a6d82-h7ppt8-files': copyOf(EARLIER, {}) } },
        );
        const done = await service.restoreInto(row as never, {} as never);
        expect(done.find(({ what }) => what === 'files')?.kind).toBe('volume');
      }
    });

    it('loads what was chosen, also when another backup was made since', async () => {
      const { service, row, repo } = given('PostgreSQL', 'dump', LATER, null);
      await service.restoreInto(row as never, {} as never);
      const [chosen] = await (
        repo as { listDbArtifactsForApp: () => Promise<object[]> }
      ).listDbArtifactsForApp();
      const since = { ...chosen, id: 'art-since', engineRef: 'backup-since' };
      Object.assign(repo, {
        findLatestDbArtifactForApp: async () => since,
        listDbArtifactsForApp: async () => [since, chosen],
      });
      expect(await service.loadDump('app-1')).toMatch(/the dump backup-1/);
    });

    it('chooses again on another rebuild, and forgets the choice of the one before', async () => {
      const first = given('PostgreSQL', 'dump', EARLIER, copyOf(LATER, PAUSED));
      await first.service.restoreInto(first.row as never, {} as never);
      await first.service.loadDump('app-1');

      const second = given('PostgreSQL', 'continuous', LATER, null, {
        row: { metadata: first.row.metadata },
      });
      await second.service.restoreInto(second.row as never, {} as never);
      expect(second.row.metadata?.['flui.rebuild.data']).toBeUndefined();
      expect(await second.service.loadDump('app-1')).toBeNull();
    });

    it('does not trust a copy taken after a rebuild that never said it ended', async () => {
      const first = given('PostgreSQL', 'dump', EARLIER, null);
      await first.service.restoreInto(first.row as never, {} as never);

      const after = new Date(Date.now() + 60_000).toISOString();
      const second = given(
        'PostgreSQL',
        'dump',
        EARLIER,
        copyOf(after, PAUSED),
        {
          row: { metadata: first.row.metadata },
        },
      );
      const done = await second.service.restoreInto(
        second.row as never,
        {} as never,
      );
      expect(done[0].kind).toBe('database');
      expect(filled(second.row)).toEqual([]);
    });

    describe('after a rebuild that did not end', () => {
      const FIRST = '2026-12-01T03:00:00Z';
      const BROKEN = '2026-12-02T03:00:00Z';
      const AFTER = '2026-12-03T03:00:00Z';
      const LAST = '2026-12-04T03:00:00Z';
      const of = (tables: number, bytes?: number) => ({
        contents: { database: 'app', tables, bytes },
      });
      const FULL = of(7, 40e6);
      const NONE = of(0, 7.7e6);
      const dump = (id: string, at: string, summary: object) => ({
        id,
        engine: 'postgres-dump',
        engineRef: `backup-${id}`,
        createdAt: new Date(at),
        manifestSummary: summary,
        locations: [{ role: 'primary', destinationId: 'dest-1' }],
      });
      const D1 = dump('d1', FIRST, FULL);
      const rebuilt = (
        dumps: ReturnType<typeof dump>[],
        copies: ReturnType<typeof copyOf>[] = [],
        choice: object = { from: 'dump', artifactId: 'd1' },
      ) => {
        const { service, row, repo } = given(
          'PostgreSQL',
          'dump',
          dumps[0],
          null,
          {
            row: {
              metadata: { 'flui.rebuild.data': { at: BROKEN, ...choice } },
            },
          },
        );
        const asked: unknown[] = [];
        Object.assign(repo, {
          listDbArtifactsForApp: async () => dumps,
          findLatestVolumeCopyForApp: async (
            _app: string,
            _claim: string,
            among?: { before: Date; kept: string[] },
          ) => {
            if (among) asked.push(among.kept);
            return (
              copies.find((c) => !among || c.createdAt <= among.before) ?? null
            );
          },
        });
        return { service, row, asked };
      };
      const again = async (made: ReturnType<typeof rebuilt>) => {
        const planned = await made.service.preview(made.row as never);
        const done = await made.service.restoreInto(
          made.row as never,
          {} as never,
        );
        expect(done).toEqual(planned);
        return {
          told: JSON.stringify(done),
          result: await made.service.loadDump('app-1'),
          choice: made.row.metadata?.['flui.rebuild.data'] as Record<
            string,
            unknown
          >,
        };
      };

      it.each<[string, object, RegExp]>([
        ['holds no tables', NONE, /it holds no tables/],
        ['holds 9 MB of tables only', of(7, 9e6), /may hold tables without/],
        ['is less than half of it', of(7, 23e6), /less than half the size/],
        ['has no size', of(7), /its size was not recorded/],
        ['does not say what it holds', {}, /does not say what it holds/],
      ])(
        'goes back to the dump from before when the later one %s, and names it',
        async (_what, summary, why) => {
          const made = rebuilt([dump('d2', AFTER, summary), D1]);
          const { told, result, choice } = await again(made);
          for (const text of [told, result]) {
            expect(text).toMatch(/backup-d2, taken 2026-12-03 03:00 UTC/);
            expect(text).toMatch(why);
          }
          expect(result).toMatch(/loaded the dump backup-d1/);
          expect(choice).toMatchObject({ artifactId: 'd1', at: BROKEN });
        },
      );

      it.each<[string, object, RegExp]>([
        ['is small too', of(7, 9e6), /may hold tables without/],
        ['is of any size', FULL, /from before is too small to compare/],
      ])(
        'goes back to a small dump from before when the later one %s',
        async (_what, summary, why) => {
          const made = rebuilt([
            dump('d2', AFTER, summary),
            dump('d1', FIRST, of(7, 9.2e6)),
          ]);
          const { result } = await again(made);
          expect(result).toMatch(/loaded the dump backup-d1/);
          expect(result).toMatch(why);
        },
      );

      it('takes the later one when it is at least half the size, and names and keeps the one from before', async () => {
        const made = rebuilt([dump('d2', AFTER, of(7, 25e6)), D1]);
        const planned = await made.service.preview(made.row as never);
        await made.service.restoreInto(made.row as never, {} as never);
        expect(JSON.stringify(planned)).toMatch(
          /backup-d1, taken 2026-12-01 03:00 UTC, is not used, because a newer one is at least half its size/,
        );
        expect(made.row.metadata?.['flui.rebuild.data']).toMatchObject({
          artifactId: 'd2',
          kept: 'd1',
        });
        const result = await made.service.loadDump('app-1');
        expect(result).toMatch(/loaded the dump backup-d2/);
        expect(result).toMatch(/backup-d1/);
      });

      it.each<[string, object]>([
        ['holds nothing', NONE],
        ['does not say it', {}],
        ['may hold tables without their rows', of(7, 10.7e6)],
      ])(
        'goes back to a copy at rest from before when the later dump %s',
        async (_what, summary) => {
          const before = copyOf(FIRST, PAUSED, { id: 'v1' });
          const made = rebuilt([dump('d2', AFTER, summary)], [before], {
            from: 'volume',
            artifactId: 'v1',
          });
          const { told, result } = await again(made);
          expect(filled(made.row)).toEqual(['flui-restore-data']);
          expect(told).toMatch(/backup-d2, taken 2026-12-03/);
          expect(result).toMatch(/came back from the copy.*2026-12-01/);
          expect(result).toMatch(/backup-d2, taken 2026-12-03/);
          expect(load).not.toHaveBeenCalled();
        },
      );

      it('gives up a copy at rest from before for a later dump with data, and keeps the copy', async () => {
        const before = copyOf(FIRST, PAUSED, { id: 'v1' });
        const made = rebuilt([dump('d2', AFTER, FULL)], [before], {
          from: 'volume',
          artifactId: 'v1',
        });
        const { told, result, choice } = await again(made);
        expect(filled(made.row)).toEqual([]);
        expect(result).toMatch(/loaded the dump backup-d2/);
        expect(told).toMatch(/the copy of its volume, taken 2026-12-01/);
        expect(choice).toMatchObject({ artifactId: 'd2', kept: 'v1' });
      });

      it('goes back to a copy taken while it wrote only when the later dump is known to be empty', async () => {
        const before = copyOf(FIRST, WRITING, { id: 'v1' });
        const empty = rebuilt([dump('d2', AFTER, NONE)], [before]);
        expect((await again(empty)).result).toMatch(
          /came back from the copy.*does not know whether that copy holds the whole/,
        );
        const unrecorded = rebuilt([dump('d2', AFTER, {})], [before]);
        const { told, result } = await again(unrecorded);
        expect(result).toMatch(/loaded the dump backup-d2/);
        expect(result).toMatch(/does not say what it holds/);
        expect(told).toMatch(/the copy of its volume, taken 2026-12-01/);
      });

      it('passes over a copy taken since, and finds the one from before beyond its date', async () => {
        const made = rebuilt(
          [dump('d2', AFTER, NONE)],
          [
            copyOf(AFTER, PAUSED, { id: 'v2' }),
            copyOf(FIRST, PAUSED, { id: 'v1' }),
          ],
          { from: 'volume', artifactId: 'v1', kept: 'd0' },
        );
        const { result, choice } = await again(made);
        expect(choice).toMatchObject({ from: 'volume', artifactId: 'v1' });
        expect(result).toMatch(
          /the copy of its volume, taken 2026-12-03 03:00 UTC, is not used/,
        );
        expect(made.asked[0]).toEqual(['v1', 'd0']);
      });

      it('uses the only dump there is, and says what is not known of it', async () => {
        const { told, result } = await again(rebuilt([dump('d2', AFTER, {})]));
        expect(told).toMatch(/after a rebuild that did not end/);
        expect(result).toMatch(/loaded the dump backup-d2/);
      });

      it('keeps the dump from before when a doubtful one was loaded, also in later rebuilds', async () => {
        const unreadable = {
          ...D1,
          locations: [
            { role: 'primary', destinationId: 'dest-1', state: 'missing' },
          ],
        };
        const made = rebuilt([dump('d2', AFTER, {}), unreadable]);
        const { choice } = await again(made);
        expect(choice).toMatchObject({ artifactId: 'd2', kept: 'd1' });
        const next = rebuilt(
          [dump('d3', LAST, {}), dump('d2', AFTER, {}), unreadable],
          [],
          made.row.metadata?.['flui.rebuild.data'] as object,
        );
        const { choice: last } = await again(next);
        expect(last).toMatchObject({
          artifactId: 'd3',
          kept: 'd1',
          at: BROKEN,
        });
        expect(last.loaded).toBeFalsy();
      });

      it('takes the newest again once the rebuild before ended', async () => {
        const made = rebuilt([dump('d2', AFTER, NONE), D1], [], {
          from: 'dump',
          artifactId: 'd1',
          loaded: true,
        });
        expect((await again(made)).result).toMatch(/dump backup-d2/);
      });
    });

    describe('when its dump could not be loaded', () => {
      type Holds = { tables: number; bytes?: number } | null;
      const failing = async (
        after: Holds,
        engineName: 'PostgreSQL' | 'MariaDB' = 'PostgreSQL',
        why = new Error('connection lost'),
      ) => {
        const made = given(
          engineName,
          'dump',
          {
            createdAt: new Date(EARLIER),
            manifestSummary: {
              contents: { database: 'app', tables: 40, bytes: 40e6 },
            },
          },
          null,
        );
        const holds = jest.fn(async (): Promise<Holds> => after);
        const engine = (
          made.service as unknown as {
            engines: { forEngine: () => Record<string, unknown> };
          }
        ).engines.forEngine();
        engine.holds = holds;
        await made.service.restoreInto(made.row as never, {} as never);
        load.mockRejectedValueOnce(why);
        await expect(made.service.loadDump('app-1')).rejects.toThrow(
          why.message,
        );
        load.mockClear();
        const choice = () =>
          made.row.metadata?.['flui.rebuild.data'] as Record<string, unknown>;
        return { ...made, holds, choice };
      };

      it('loads again a MariaDB left with 20 of 40 tables that nobody could count', async () => {
        const { service, holds, choice } = await failing(null, 'MariaDB');
        expect(choice().left).toBeUndefined();
        holds.mockResolvedValue({ tables: 20, bytes: 20e6 });
        expect(await service.loadDump('app-1')).toMatch(/loaded the dump/);
        expect(load).toHaveBeenCalledTimes(1);
      });

      it.each<[string, Holds, Holds]>([
        [
          'is still empty',
          { tables: 0, bytes: 7.7e6 },
          { tables: 0, bytes: 7.7e6 },
        ],
        [
          'has tables an application made for itself',
          { tables: 0, bytes: 7.7e6 },
          { tables: 12, bytes: 9e6 },
        ],
        [
          'has what the failed load left',
          { tables: 20, bytes: 30e6 },
          { tables: 20, bytes: 30.4e6 },
        ],
        ['cannot be read any more', { tables: 0, bytes: 7.7e6 }, null],
      ])('is loaded again when the database %s', async (_what, left, now) => {
        const { service, holds, choice } = await failing(left);
        holds.mockResolvedValue(now);
        expect(await service.loadDump('app-1')).toMatch(/loaded the dump/);
        expect(load).toHaveBeenCalledTimes(1);
        expect(choice().loaded).toBe(true);
      });

      it.each<['PostgreSQL' | 'MariaDB', Holds, Holds]>([
        [
          'PostgreSQL',
          { tables: 0, bytes: 7.7e6 },
          { tables: 40, bytes: 39e6 },
        ],
        ['MariaDB', { tables: 20, bytes: 15e6 }, { tables: 40, bytes: 31e6 }],
        ['MariaDB', { tables: 40, bytes: 15e6 }, { tables: 40, bytes: 31e6 }],
      ])(
        'is never loaded over what somebody restored by hand in %s, however often it is tried, until it is emptied',
        async (engineName, left, restored) => {
          const { service, holds, choice } = await failing(left, engineName);
          holds.mockResolvedValue(restored);
          for (let run = 0; run < 4; run++) {
            await expect(service.loadDump('app-1')).rejects.toThrow(
              /did not leave there \(40 table\(s\), \d+ MB\), so nothing was loaded.*empty the database.*leave it as it is.*flui app stop linkding-7a6d82-h7ppt8/,
            );
          }
          expect(load).not.toHaveBeenCalled();
          expect(choice()).toMatchObject({ artifactId: 'art-db' });
          expect(choice().loaded).toBeFalsy();

          holds.mockResolvedValue({ tables: 0, bytes: 0 });
          expect(await service.loadDump('app-1')).toMatch(/loaded the dump/);
          expect(choice().loaded).toBe(true);
        },
      );

      it('counts nothing after a load nobody saw the end of', async () => {
        const { holds, choice } = await failing(
          { tables: 3, bytes: 9e6 },
          'MariaDB',
          new LoadNotSeenError('the cluster did not answer'),
        );
        expect(holds).not.toHaveBeenCalled();
        expect(choice().left).toBeUndefined();
      });

      it('is not passed over in silence once it can no longer be read', async () => {
        const { service, repo, choice } = await failing(null);
        Object.assign(repo, {
          listDbArtifactsForApp: async () => [],
          findLatestDbArtifactForApp: async () => null,
        });
        await expect(service.loadDump('app-1')).rejects.toThrow(
          /can no longer be read, so the database is running without it/,
        );
        expect(choice().loaded).toBeFalsy();
      });
    });

    it('speaks of the copy, not of the continuous backup, when nobody knows whether the copy is whole', async () => {
      const { service, row } = given(
        'PostgreSQL',
        'continuous',
        EARLIER,
        copyOf(LATER, WRITING),
      );
      const [database, data] = await service.restoreInto(
        row as never,
        {} as never,
      );
      expect(JSON.stringify(database)).not.toMatch(/whole database/);
      expect(data).toMatchObject({
        kind: 'empty',
        why: expect.stringMatching(
          /the copy of its volume, taken 2026-12-02 03:00 UTC, is not used, and Flui does not know whether that copy holds the whole database/,
        ),
      });
      expect(await service.loadDump('app-1')).toBeNull();
    });

    describe('with its other volumes in another destination', () => {
      const FILES = 'linkding-7a6d82-h7ppt8-files';
      const elsewhere = (id: string) => ({
        locations: [
          {
            role: 'primary',
            destinationId: id,
            objectKeyPrefix: `flui/cl-1/linkding/${id}`,
          },
        ],
      });

      it.each(['PostgreSQL inside an application', 'MariaDB'] as const)(
        'loads the dump of %s rather than leave the other volume empty, and names the newer copy',
        async (engine) => {
          const { service, row } = given(
            engine,
            'dump',
            EARLIER,
            copyOf(LATER, PAUSED, elsewhere('dest-a')),
            { others: { [FILES]: copyOf(EARLIER, {}, elsewhere('dest-b')) } },
          );
          const planned = await service.preview(row as never);
          const done = await service.restoreInto(row as never, {} as never);
          expect(done).toEqual(planned);
          expect(done[0].kind).toBe('database');
          expect(done.find(({ what }) => what === 'files')?.kind).toBe(
            'volume',
          );
          expect(done.find(({ what }) => what === 'data')).toMatchObject({
            kind: 'empty',
            why: expect.stringMatching(
              /taken 2026-12-02 03:00 UTC, is newer and is not used, because the copy of the volume files is in a different destination/,
            ),
          });
          expect(filled(row)).toEqual(['flui-restore-files']);
          expect(await service.loadDump('app-1')).toMatch(/loaded the dump/);
        },
      );
    });

    it('says that it cannot tell which volume holds the database, in the plan and in the result', async () => {
      const { service, row } = given('PostgreSQL', 'dump', LATER, null, {
        row: {
          env: [],
          volumes: [
            { name: 'data', mountPath: '/bitnami/postgresql' },
            { name: 'files', mountPath: '/files' },
          ],
        },
        others: { [CLAIM]: copyOf(EARLIER, PAUSED) },
      });
      const planned = await service.preview(row as never);
      const done = await service.restoreInto(row as never, {} as never);
      expect(done).toEqual(planned);
      const said =
        /cannot tell which of its volumes holds the database.*the dump is loaded over them/;
      expect(done[0]).toMatchObject({
        kind: 'database',
        from: expect.stringMatching(said),
      });
      expect(done[1].kind).toBe('volume');
      expect(await service.loadDump('app-1')).toMatch(said);
    });

    it('is backed up again after its volume was used', async () => {
      const { service, row } = given(
        'PostgreSQL',
        'dump',
        EARLIER,
        copyOf(LATER, PAUSED),
      );
      await service.restoreInto(row as never, {} as never);
      await service.loadDump('app-1');
      const engine = (
        service as unknown as {
          engines: { forEngine: () => Record<string, unknown> };
        }
      ).engines.forEngine();
      engine.enable = jest.fn();
      const { policyRepo } = service as unknown as {
        policyRepo: { findDbPolicyForApp: () => Promise<object> };
      };
      policyRepo.findDbPolicyForApp = async () => ({
        id: 'pol-1',
        engine: 'postgres-dump',
        destinations: [{ role: 'primary', destinationId: 'dest-1' }],
      });
      expect(await service.rearm('app-1')).toEqual({
        policyId: 'pol-1',
        continuous: false,
      });
      expect(engine.enable).toHaveBeenCalledTimes(1);
    });
  });

  describe('what it says when it cannot', () => {
    it('separates a copy it cannot read from a copy that does not exist', async () => {
      // `record()` writes a location only when the copy went to a registered
      // destination. Reporting "no copy" for one taken against a bucket
      // somebody passed by hand sends its owner looking for the wrong thing.
      const service = make({
        volumeArtifacts: {
          'linkding-7a6d82-h7ppt8-data': copy({ locations: [] }),
        },
      });

      const [outcome] = await service.restoreInto(app(), {} as never);
      expect((outcome as { why: string }).why).toMatch(/no credentials/);
    });

    it('does not stop at the database when there is nothing to restore it from', async () => {
      // An application can be a database with an uploads directory beside it.
      // Returning early on the database left the volume unexamined and silent.
      const service = make({
        dbPolicy: { id: 'pol-1', engine: 'postgres' },
        dbArtifact: null,
        volumeArtifacts: {
          'linkding-7a6d82-h7ppt8-data': copy(),
        },
      });

      const outcomes = await service.restoreInto(app(), {} as never);
      expect(outcomes.map((o) => o.what)).toEqual(['database', 'data']);
      expect(outcomes[1].kind).toBe('volume');
    });
  });

  describe('the init container it writes', () => {
    it('copies rather than syncs, and stops on a marker', async () => {
      // A sync makes the claim match the bucket: a pod that restarts after the
      // application has written would delete that work.
      const service = make({
        volumeArtifacts: { 'linkding-7a6d82-h7ppt8-data': copy() },
      });
      const row = app();

      await service.restoreInto(row, {} as never);
      const init = (row as never as { companions: { initContainers: never[] } })
        .companions.initContainers[0] as unknown as {
        name: string;
        command: string[];
        mounts: Array<{ name: string }>;
      };

      expect(init.name).toBe('flui-restore-data');
      expect(init.command[2]).toMatch(/rclone copy/);
      expect(init.command[2]).not.toMatch(/rclone sync/);
      expect(init.command[2]).toMatch(/\.flui-restored/);
      expect(init.mounts[0].name).toBe('data');
    });

    it('keeps the bucket credentials out of the pod spec', async () => {
      // They land in the application's own Secret, which is what `inheritAppEnv`
      // reads — a value in the container spec is readable by anyone who can get
      // the pod, and is stored in the cluster datastore in the clear.
      const service = make({
        volumeArtifacts: { 'linkding-7a6d82-h7ppt8-data': copy() },
      });
      const row = app();

      await service.restoreInto(row, {} as never);
      const env = (row as never as { env: Array<Record<string, unknown>> }).env;
      const secret = env.find(
        (e) => e.name === 'RCLONE_CONFIG_FLUI_SECRET_ACCESS_KEY',
      );
      expect(secret?.secret).toBe(true);
      expect(secret?.value).toBe('plain-SK');

      const init = (row as never as { companions: { initContainers: never[] } })
        .companions.initContainers[0] as unknown as {
        inheritAppEnv: boolean;
        env: Array<{ name: string; value: string }>;
      };
      expect(init.inheritAppEnv).toBe(true);
      expect(init.env.map((e) => e.name)).toEqual([
        'FLUI_RESTORE_PREFIX',
        'FLUI_RESTORE_OWN',
        'FLUI_RESTORE_ENCRYPTED',
      ]);
    });

    it('reads an encrypted copy through flui_crypt, its key in the Secret only', async () => {
      const service = make({
        volumeArtifacts: {
          'linkding-7a6d82-h7ppt8-data': copy({
            manifestSummary: {
              sink: 's3-archive',
              repository: { objectKeyPrefix: 'p', cipher: 'rclone-crypt-v1' },
            },
          }),
        },
      });
      const row = app();

      await service.restoreInto(row, {} as never);
      const env = (row as never as { env: Array<Record<string, unknown>> }).env;
      const keys = env.filter((e) =>
        String(e.name).startsWith('FLUI_RESTORE_CRYPT_'),
      );
      expect(keys.map((e) => e.name)).toEqual([
        'FLUI_RESTORE_CRYPT_PASSWORD',
        'FLUI_RESTORE_CRYPT_PASSWORD2',
      ]);
      expect(keys.every((e) => e.secret === true)).toBe(true);

      const init = (row as never as { companions: { initContainers: never[] } })
        .companions.initContainers[0] as unknown as {
        command: string[];
        env: Array<{ name: string; value: string }>;
      };
      expect(
        init.env.find((e) => e.name === 'FLUI_RESTORE_ENCRYPTED')?.value,
      ).toBe('1');
      expect(init.command[2]).toContain('REMOTE=flui_crypt');
      expect(init.command[2]).toContain('rclone obscure -');
      for (const k of keys) {
        expect(JSON.stringify(init)).not.toContain(String(k.value));
      }
    });

    it('reads a copy taken before encryption in plain, and adds no key', async () => {
      const service = make({
        volumeArtifacts: { 'linkding-7a6d82-h7ppt8-data': copy() },
      });
      const row = app();

      await service.restoreInto(row, {} as never);
      const env = (row as never as { env: Array<{ name: string }> }).env;
      expect(env.some((e) => e.name.startsWith('FLUI_RESTORE_CRYPT_'))).toBe(
        false,
      );
      const init = (row as never as { companions: { initContainers: never[] } })
        .companions.initContainers[0] as unknown as {
        env: Array<{ name: string; value: string }>;
      };
      expect(
        init.env.find((e) => e.name === 'FLUI_RESTORE_ENCRYPTED')?.value,
      ).toBe('');
    });

    it('does not restore from a copy whose plaintext was retired', async () => {
      const service = make({
        volumeArtifacts: {
          'linkding-7a6d82-h7ppt8-data': copy({
            locations: [
              {
                role: 'primary',
                destinationId: 'dest-1',
                objectKeyPrefix: 'flui/cl-1/linkding/old',
                state: 'expired',
              },
            ],
          }),
        },
      });

      const [outcome] = await service.restoreInto(app(), {} as never);
      expect(outcome.kind).toBe('empty');
    });

    it('hands the restored files to the user the application runs as', async () => {
      const service = make({
        volumeArtifacts: { 'linkding-7a6d82-h7ppt8-data': copy() },
      });
      const row = app({ securityContext: { runAsUser: 1000, fsGroup: 1000 } });

      await service.restoreInto(row, {} as never);
      const init = (row as never as { companions: { initContainers: never[] } })
        .companions.initContainers[0] as unknown as {
        env: Array<{ name: string; value: string }>;
      };
      expect(init.env.find((e) => e.name === 'FLUI_RESTORE_OWN')?.value).toBe(
        '1000:1000',
      );
    });
  });

  describe('preview', () => {
    it('decides the same thing without writing any of it', async () => {
      const service = make({
        volumeArtifacts: { 'linkding-7a6d82-h7ppt8-data': copy() },
      });
      const row = app();

      const outcomes = await service.preview(row);
      expect(outcomes[0].kind).toBe('volume');
      expect(
        (row as never as { companions: { initContainers?: never[] } })
          .companions.initContainers,
      ).toBeUndefined();
      expect(
        (row as never as { env: Array<{ name: string }> }).env.map(
          (e) => e.name,
        ),
      ).toEqual(['TZ']);
    });
  });

  describe('forget', () => {
    it('takes the credentials and the init container back off the row', async () => {
      const service = make({
        volumeArtifacts: { 'linkding-7a6d82-h7ppt8-data': copy() },
      });
      const row = app({
        env: [
          { name: 'TZ', value: 'UTC' },
          { name: 'FLUI_POSTGRES_RESTORE', value: '1' },
        ],
      });
      await service.restoreInto(row, {} as never);
      (
        service as unknown as Record<string, Record<string, unknown>>
      ).appRepo.findOne = async () => row;

      await service.forget('app-1');

      const r = row as never as {
        env: Array<{ name: string }>;
        companions: { initContainers: never[] };
      };
      expect(r.env.map((e) => e.name)).toEqual(['TZ']);
      expect(r.companions.initContainers).toEqual([]);
    });
  });

  describe('how far back the database comes', () => {
    it('asks for the last archived moment, never for the backup set itself', async () => {
      // Naming the artifact's label pinned recovery to when that backup was
      // taken. On a real rebuild the base was 3h51m old, every WAL since was
      // archived without error, and the database came back missing all of it
      // and reported success. Both engines read "no target" as "newest base,
      // then everything after it".
      const built: unknown[][] = [];
      const service = make({
        dbPolicy: { id: 'pol-1', engine: 'postgres' },
        dbArtifact: {
          id: 'art-db',
          engineRef: '20260905-193009F',
          locations: [{ role: 'primary', destinationId: 'dest-1' }],
        },
      });
      (service as unknown as Record<string, Record<string, unknown>>).engines =
        {
          all: () => [{ restoreEnvPrefix: 'FLUI_PG_' }],
          forEngine: () => ({
            restoreEnvPrefix: 'FLUI_PG_',
            buildRestoreEnv: (...args: unknown[]) => {
              built.push(args);
              return { FLUI_PG_RESTORE: '1' };
            },
          }),
        };

      const [outcome] = await service.restoreInto(
        app({ volumes: [] }),
        {} as never,
      );

      // third arg = instant, fourth = base label. Both must be absent.
      expect(built[0][2]).toBeUndefined();
      expect(built[0][3]).toBeUndefined();
      expect((outcome as { from: string }).from).toMatch(
        /every log archived after it/,
      );
    });

    it('restores from the repository the artifact names, and keeps its key in the Secret', async () => {
      const built: unknown[][] = [];
      const summary = {
        repository: {
          objectKeyPrefix: 'pgbackrest/app-1/encrypted/',
          cipher: 'aes-256-cbc',
        },
      };
      const service = make({
        dbPolicy: { id: 'pol-1', engine: 'postgres' },
        dbArtifact: {
          id: 'art-db',
          manifestSummary: summary,
          locations: [{ role: 'primary', destinationId: 'dest-1' }],
        },
      });
      (service as unknown as Record<string, Record<string, unknown>>).engines =
        {
          all: () => [{ restoreEnvPrefix: 'FLUI_PG_' }],
          forEngine: () => ({
            restoreEnvPrefix: 'FLUI_PG_',
            buildRestoreEnv: (...args: unknown[]) => {
              built.push(args);
              return { FLUI_PG_RESTORE: '1', FLUI_PG_CIPHER_PASS: 'k' };
            },
          }),
        };
      const row = app({ volumes: [] });

      await service.restoreInto(row, {} as never);

      expect(built[0][5]).toBe(summary);
      const env = (row as never as { env: Array<Record<string, unknown>> }).env;
      expect(env.find((e) => e.name === 'FLUI_PG_CIPHER_PASS')?.secret).toBe(
        true,
      );
    });
  });
  describe('a volume whose newest copy is a kopia snapshot', () => {
    const kopiaCopy = (over: Record<string, unknown> = {}) =>
      copy({
        id: 'art-k',
        engine: 'kopia',
        createdAt: new Date('2026-09-30T03:30:00Z'),
        manifestSummary: {
          sink: 'kopia',
          quiesce: 'none',
          kopia: {
            snapshotId: 'k0123456789abcdef',
            rootObject: 'kroot',
            source: 'flui@flui-app-1:/flui/volumes/linkding-7a6d82-h7ppt8-data',
            repositoryPrefix: 'kopia/app-1/',
          },
        },
        locations: [
          {
            role: 'primary',
            destinationId: 'dest-1',
            state: 'available',
            objectKeyPrefix: 'kopia/app-1/',
          },
        ],
        ...over,
      });

    it('fills the volume with kopia, read-only, before the application starts', async () => {
      const service = make({
        volumeArtifacts: { 'linkding-7a6d82-h7ppt8-data': kopiaCopy() },
      });
      const row = app();

      const outcomes = await service.restoreInto(row, {} as never);

      expect(outcomes).toEqual([
        {
          kind: 'volume',
          what: 'data',
          from: 'the kopia snapshot k0123456789abcdef, taken 2026-09-30 03:30 UTC',
        },
      ]);
      const companions = (row as never as { companions: any }).companions;
      const init = companions.initContainers[0];
      expect(init.name).toBe('flui-restore-data');
      expect(init.image).toMatch(
        /^ghcr\.io\/flui-cloud\/kopia:0\.23\.1@sha256:/,
      );
      const script = init.command[2] as string;
      expect(script).toContain('repository connect "$@" --readonly');
      expect(script).toContain('--override-username=flui-api');
      expect(script).toContain('.flui-restored');
      expect(init.mounts).toEqual([
        { name: 'data', mountPath: '/flui-restore' },
        { name: 'flui-restore-kopia-work', mountPath: '/flui/work' },
      ]);
      expect(companions.volumes).toEqual([
        { name: 'flui-restore-kopia-work', emptyDir: { sizeLimit: '2Gi' } },
      ]);
      const env = Object.fromEntries(
        init.env.map((e: { name: string; value: string }) => [e.name, e.value]),
      );
      expect(env.FLUI_KOPIA_PRIMARY).toBe('k0123456789abcdef');
      expect(env.FLUI_KOPIA_BUCKET).toBe('flui-backups');
      expect(env.FLUI_KOPIA_ENDPOINT).toBe('s3.fr-par.scw.cloud');
      expect(env.FLUI_KOPIA_PREFIX).toBe('kopia/app-1/');
      expect(env.FLUI_KOPIA_HOST).toBe('flui-app-1');
      expect(env.FLUI_KOPIA_SQLITE).toBeUndefined();
    });

    it('keeps the repository password and the keys in the Secret, under names no AWS client reads', async () => {
      const service = make({
        volumeArtifacts: { 'linkding-7a6d82-h7ppt8-data': kopiaCopy() },
      });
      const row = app();

      await service.restoreInto(row, {} as never);

      const env = (row as never as { env: Array<Record<string, unknown>> }).env;
      const byName = Object.fromEntries(env.map((e) => [e.name, e]));
      for (const name of [
        'FLUI_RESTORE_KOPIA_PASSWORD',
        'FLUI_RESTORE_KOPIA_ACCESS_KEY',
        'FLUI_RESTORE_KOPIA_SECRET_KEY',
      ]) {
        expect(byName[name]?.secret).toBe(true);
      }
      expect(byName.FLUI_RESTORE_KOPIA_ACCESS_KEY.value).toBe('plain-AK');
      // The same derivation the snapshot Jobs used, from the same passphrase.
      const { deriveKopiaPassword } = jest.requireActual(
        '../utils/kopia-repository.util',
      );
      expect(byName.FLUI_RESTORE_KOPIA_PASSWORD.value).toBe(
        deriveKopiaPassword('dest-passphrase', 'app-1'),
      );
      expect(env.some((e) => String(e.name).startsWith('AWS_'))).toBe(false);
      expect(env.some((e) => String(e.name).startsWith('RCLONE_'))).toBe(false);
      const init = (row as never as { companions: any }).companions
        .initContainers[0];
      expect(JSON.stringify(init.env)).not.toContain('plain-');
    });

    it('lays the SQLite copies over the volume, the way a restore Job does', async () => {
      const summary = kopiaCopy().manifestSummary as Record<string, any>;
      const service = make({
        volumeArtifacts: {
          'linkding-7a6d82-h7ppt8-data': kopiaCopy({
            manifestSummary: {
              ...summary,
              quiesce: 'sqlite-snapshot',
              dataDirectoryDetected: 'sqlite',
              kopia: {
                ...summary.kopia,
                sqlite: {
                  snapshotId: 'ksqlite',
                  rootObject: 'r',
                  source: 's',
                },
              },
            },
          }),
        },
      });
      const row = app();

      await service.restoreInto(row, {} as never);

      const init = (row as never as { companions: any }).companions
        .initContainers[0];
      const env = Object.fromEntries(
        init.env.map((e: { name: string; value: string }) => [e.name, e.value]),
      );
      expect(env.FLUI_KOPIA_SQLITE).toBe('ksqlite');
      const script = init.command[2] as string;
      expect(script.indexOf('"$FLUI_KOPIA_PRIMARY" "$d"')).toBeLessThan(
        script.indexOf('"$FLUI_KOPIA_SQLITE" "$d"'),
      );
    });

    it('restores an rclone archive and a kopia snapshot side by side from one destination', async () => {
      const service = make({
        volumeArtifacts: {
          'linkding-7a6d82-h7ppt8-data': kopiaCopy(),
          'linkding-7a6d82-h7ppt8-media': copy(),
        },
      });
      const row = app({
        volumes: [
          { name: 'data', mountPath: '/d' },
          { name: 'media', mountPath: '/m' },
        ],
      });

      const outcomes = await service.restoreInto(row, {} as never);

      expect(outcomes.map((o) => o.kind)).toEqual(['volume', 'volume']);
      const images = (
        row as never as { companions: any }
      ).companions.initContainers.map((c: { image: string }) => c.image);
      expect(images[0]).toMatch(/^ghcr\.io\/flui-cloud\/kopia:/);
      expect(images[1]).toMatch(/^rclone\//);
      const names = (row as never as { env: Array<{ name: string }> }).env.map(
        (e) => e.name,
      );
      expect(names).toEqual(
        expect.arrayContaining([
          'RCLONE_CONFIG_FLUI_ACCESS_KEY_ID',
          'FLUI_RESTORE_KOPIA_PASSWORD',
        ]),
      );
    });

    it('says why when the destination holds no passphrase to open the repository', async () => {
      const service = make({
        volumeArtifacts: { 'linkding-7a6d82-h7ppt8-data': kopiaCopy() },
      });
      (service as unknown as Record<string, unknown>).destinations = {
        decryptPassphrase: () => undefined,
      };
      const row = app();

      const outcomes = await service.restoreInto(row, {} as never);

      expect(outcomes).toEqual([
        {
          kind: 'empty',
          what: 'data',
          why: expect.stringMatching(/holds no passphrase/),
        },
      ]);
      expect(
        (row as never as { companions: any }).companions.initContainers,
      ).toBeUndefined();
    });

    it('takes the kopia init container, its work volume and its keys back off the row', async () => {
      const service = make({
        volumeArtifacts: { 'linkding-7a6d82-h7ppt8-data': kopiaCopy() },
      });
      const row = app({
        companions: { volumes: [{ name: 'shipper-conf', emptyDir: {} }] },
      });
      await service.restoreInto(row, {} as never);
      (service as unknown as Record<string, unknown>).appRepo = {
        findOne: async () => row,
        save: jest.fn(async (a: unknown) => a),
      };

      await service.forget('app-1');

      const after = row as never as {
        env: Array<{ name: string }>;
        companions: any;
      };
      expect(after.env).toEqual([{ name: 'TZ', value: 'UTC' }]);
      expect(after.companions.initContainers).toEqual([]);
      expect(after.companions.volumes).toEqual([
        { name: 'shipper-conf', emptyDir: {} },
      ]);
    });
  });
});
