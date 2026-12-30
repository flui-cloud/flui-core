import { ActionSubjectNames, withNameOf } from './action-subject-names';
import { subjectTableOf } from './action-cycle.core';
import { targetIn } from './copy-target.core';
import { CLUSTER_CURRENCY } from '../infrastructure/scaling/scaling-consequence';

const ID = '9f68e8cd-1259-44eb-bcaa-74beeef24ba1';

describe('a request names its subject', () => {
  it('tells a spending ceiling the currency of its cluster, out of sight', async () => {
    const query = jest.fn().mockResolvedValue([{ provider: 'hetzner' }]);
    const names = new ActionSubjectNames({ query } as never);
    const told = (await names.told(
      'PATCH /infrastructure/scaling-groups/:id',
      { id: ID },
      { limits: { maxMonthlyCost: 30 } },
    )) as Record<symbol, string>;
    expect(told[CLUSTER_CURRENCY]).toBe('EUR');
    expect(JSON.stringify(told)).toBe('{"limits":{"maxMonthlyCost":30}}');
  });

  it('knows which routes name an application, a key, a cluster or a scaling group', () => {
    expect(subjectTableOf('DELETE /applications/:id/install')).toBe(
      'applications',
    );
    expect(subjectTableOf('PATCH /auth/api-keys/:id/scopes')).toBe('api_keys');
    expect(subjectTableOf('POST /infrastructure/clusters/:id/workers')).toBe(
      'infrastructure_clusters',
    );
    expect(
      subjectTableOf('PATCH /infrastructure/scaling-groups/:id/floor'),
    ).toBe('infrastructure_scaling_groups');
    expect(subjectTableOf('DELETE /app-migrations/:id')).toBeUndefined();
  });

  it('puts the name where the id was', async () => {
    const query = jest.fn().mockResolvedValue([{ name: 'flui-managed' }]);
    const names = new ActionSubjectNames({ query } as never);
    await expect(
      names.label('DELETE /applications/:id/install', { id: ID }),
    ).resolves.toEqual({ id: 'flui-managed' });
    expect(query.mock.calls[0][1]).toEqual([ID]);
  });

  it('names the databases that go with a deleted application', async () => {
    const query = jest.fn(async (sql: string) =>
      sql.includes('application_services')
        ? [{ id: 's1', name: 'db', block: 'postgresql' }]
        : [{ name: 'shop' }],
    );
    const names = new ActionSubjectNames({ query } as never);
    await expect(
      names.label('DELETE /applications/:id', { id: ID }),
    ).resolves.toEqual({ id: 'shop (with its postgresql "db")' });
    await expect(
      names.label('PATCH /applications/:id', { id: ID }),
    ).resolves.not.toEqual({ id: 'shop (with its postgresql "db")' });
  });

  it('names the databases installed only for a catalog app', async () => {
    const DEP = '7c1e0c1a-0b0a-4a0e-8f57-5a7a5b7f0001';
    const install = {
      id: ID,
      name: 'Umami',
      applicationIds: ['one', 'two'],
      dependencyInstallIds: [DEP],
    };
    const query = jest.fn(async (sql: string, args: unknown[]) => {
      if (sql.includes('application_services')) return [];
      if (sql.includes('ANY(')) {
        return [{ id: DEP, name: 'Umami database', block: 'postgresql' }];
      }
      if (sql.includes('catalog_installs')) return [install];
      return args.length ? [{ name: 'umami-web' }] : [];
    });
    const names = new ActionSubjectNames({ query } as never);
    await expect(
      names.label('DELETE /applications/:id/install', { id: ID }),
    ).resolves.toEqual({
      id: 'umami-web (with its postgresql "Umami database")',
    });
    await expect(
      names.label('DELETE /catalog/installs/:id', { id: ID }),
    ).resolves.toEqual({ id: 'Umami (with its postgresql "Umami database")' });
    // One component of two: the database stays with the other.
    await expect(
      names.label('DELETE /applications/:id', { id: ID }),
    ).resolves.toEqual({ id: 'umami-web' });
  });

  it('keeps the id when there is no name, no row, or no database', async () => {
    const none = new ActionSubjectNames({
      query: jest.fn().mockResolvedValue([]),
    } as never);
    const down = new ActionSubjectNames({
      query: jest.fn().mockRejectedValue(new Error('x')),
    } as never);
    await expect(
      none.label('DELETE /applications/:id/install', { id: ID }),
    ).resolves.toEqual({ id: ID });
    await expect(
      down.label('PATCH /auth/api-keys/:id/scopes', { id: ID }),
    ).resolves.toEqual({ id: ID });
  });

  it('names the project and the stack of a path, each from its own table', async () => {
    const STACK = '7a1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b';
    const query = jest.fn(async (sql: string) => [
      { name: sql.includes('"stacks"') ? 'Shop' : 'Web team' },
    ]);
    const names = new ActionSubjectNames({ query } as never);
    const asked = { projectId: ID, stackId: STACK };
    await expect(
      names.label('DELETE /projects/:projectId/stacks/:stackId', asked),
    ).resolves.toEqual({ projectId: 'Web team', stackId: 'Shop' });
    expect(query.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      [ID],
      [STACK],
    ]);
    expect(asked).toEqual({ projectId: ID, stackId: STACK });
  });

  it('keeps one id when only the other has a name', async () => {
    const query = jest.fn(async (sql: string) =>
      sql.includes('"stacks"') ? [] : [{ name: 'Web team' }],
    );
    const names = new ActionSubjectNames({ query } as never);
    await expect(
      names.label('PATCH /projects/:projectId/stacks/:stackId', {
        projectId: ID,
        stackId: 'app:1',
      }),
    ).resolves.toEqual({ projectId: 'Web team', stackId: 'app:1' });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('asks nothing when it cannot read which databases would go', async () => {
    const down = new ActionSubjectNames({
      query: jest.fn().mockRejectedValue(new Error('x')),
    } as never);
    for (const action of [
      'DELETE /applications/:id',
      'DELETE /applications/:id/install',
      'DELETE /catalog/installs/:id',
    ]) {
      await expect(down.alsoTaken(action, { id: ID })).rejects.toThrow(
        /Nothing was changed/,
      );
    }
    await expect(
      down.alsoTaken('PATCH /auth/api-keys/:id/scopes', { id: ID }),
    ).resolves.toEqual([]);
  });

  describe('copying the data of the original again into a permanent copy', () => {
    const AGAIN =
      'POST /projects/:projectId/stacks/:stackId/cloning/retry-from-production';
    const binding = { projectId: ID, stackId: ID };
    const over = (asked: unknown, choice: unknown, again?: unknown) =>
      new ActionSubjectNames({
        query: async (sql: string) =>
          sql.includes('cloning')
            ? [{ asked, choice, again }]
            : [{ name: 'Shop two' }],
      } as never);
    const CHOICE = [
      { component: 'postgres', use: 'copy' },
      { component: 'cache', use: 'empty' },
    ];

    it('names the data it was asked for before, and spends no yes on another choice', async () => {
      const names = over(true, CHOICE);
      expect((await names.label(AGAIN, binding, {})).stackId).toBe(
        'Shop two (with the data of "postgres")',
      );
      const taken = async (choice: unknown) =>
        (await over(true, choice).alsoTaken(AGAIN, binding, {})).map(
          (t) => t.id,
        );
      const both = CHOICE.map((c) => ({ ...c, use: 'copy' }));
      expect(await taken(CHOICE)).not.toEqual(await taken(both));
    });

    it('names the backup it comes from, and spends no yes on another one', async () => {
      const from = (more: object) => [
        { component: 'postgres', use: 'copy', from: 'backup', ...more },
      ];
      const first = { artifactId: ID, takenAt: '2026-12-20T10:00:00.000Z' };
      const label = async (choice: unknown) =>
        (await over(true, choice).label(AGAIN, binding, {})).stackId;
      expect(await label(from(first))).toBe(
        'Shop two (with the data of "postgres" from its backup of 2026-12-20 10:00:00 UTC)',
      );
      expect(await label(from({ fresh: true }))).toBe(
        'Shop two (with the data of "postgres" from a new backup of it)',
      );
      const taken = (choice: unknown) =>
        over(true, choice).alsoTaken(AGAIN, binding, {});
      expect(await taken(from(first))).not.toEqual(
        await taken(from({ ...first, artifactId: 'another' })),
      );
    });

    it('spends no yes on data of now for data of a new backup, or of another moment', async () => {
      const id = async (more: object) =>
        (
          await over(true, [
            { component: 'postgres', use: 'copy', ...more },
          ]).alsoTaken(AGAIN, binding, {})
        )[0].id;
      const all = await Promise.all(
        [
          {},
          { from: 'backup' },
          { from: 'backup', fresh: true },
          { from: 'backup', artifactId: ID },
          { from: 'backup', artifactId: ID, at: '2026-12-20T10:00:00Z' },
        ].map(id),
      );
      expect(new Set(all).size).toBe(all.length);
      expect(await id({ from: 'live' })).toBe(all[0]);
    });

    it('names the keys that were to be written again, unless the request says of its keys', async () => {
      const keys = [{ component: 'api', variable: 'SALT_KEY' }];
      const names = over(true, CHOICE, keys);
      const body = { databases: CHOICE };
      const [key, ...others] = await names.alsoTaken(AGAIN, binding, body);
      expect(others).toEqual([]);
      expect(key.label).toContain('"SALT_KEY" of "api"');
      const dataKeys = [{ component: 'api', name: 'SALT_KEY', use: 'new' }];
      expect(
        await names.alsoTaken(AGAIN, binding, { ...body, dataKeys }),
      ).toEqual([]);
      expect(await names.alsoTaken(AGAIN, binding, {})).toHaveLength(2);
    });

    it('leaves it to the request when that says it', async () => {
      const names = over(true, CHOICE);
      const body = { databases: CHOICE };
      expect(await names.alsoTaken(AGAIN, binding, body)).toEqual([]);
      expect((await names.label(AGAIN, binding, body)).stackId).toBe(
        'Shop two',
      );
    });

    it('says so when there was no choice, and nothing of one without data', async () => {
      const all = await over(true, null).label(AGAIN, binding, null);
      expect(all.stackId).toContain('but that of Redis and Valkey');
      expect(await over(false, null).alsoTaken(AGAIN, binding, {})).toEqual([]);
    });

    it('asks nothing when it cannot be read', async () => {
      const down = new ActionSubjectNames({
        query: () => Promise.reject(new Error('down')),
      } as never);
      await expect(down.alsoTaken(AGAIN, binding, {})).rejects.toThrow(
        'could not read which data this would copy',
      );
    });
  });

  describe('a request for a copy', () => {
    const BASE = 'POST /projects/:projectId/stacks/:stackId';
    const MAKES = `${BASE}/instances/from-production`;
    const CLONES = `${BASE}/clone/from-production`;
    const AGAIN = `${BASE}/cloning/retry-from-production`;
    const REPLACES =
      'POST /projects/:projectId/stack-instances/:instanceId/recreate-from-production';
    const MILAN = '0b0c0d0e-0000-4000-8000-00000000000a';
    const PARIS = '0b0c0d0e-0000-4000-8000-00000000000b';
    const OTHER = '0b0c0d0e-0000-4000-8000-00000000000c';
    const binding = { projectId: ID, stackId: ID, instanceId: ID };
    const at = new Date('2026-12-20T10:00:00Z');
    const NAMES = [
      { id: MILAN, name: 'milan' },
      { id: PARIS, name: 'paris' },
      { id: ID, name: 'Shop' },
      { id: OTHER, name: 'Two' },
    ];
    const known = (more: object = {}, choice: unknown = null) => {
      const query = jest.fn(async (sql: string, args: unknown[]) => {
        if (sql.includes('backup_artifacts')) {
          return [{ id: ID, component: 'db', takenAt: at }];
        }
        if (sql.includes('AS choice')) return [{ asked: true, choice }];
        if (sql.includes('volumes')) {
          const kept = { labels: {}, volumes: [{ name: 'v' }] };
          return [
            { ...kept, component: 'db', imageRef: 'postgres:17' },
            { ...kept, component: 'files', imageRef: 'ghcr.io/acme/api:1' },
            { component: 'web', labels: {}, volumes: [], imageRef: 'acme/w' },
          ];
        }
        if (sql.includes('UNION')) {
          return NAMES.filter((n) => args.includes(n.id));
        }
        return [
          {
            stackId: ID,
            from: MILAN,
            to: MILAN,
            projectId: ID,
            fromProject: ID,
            ...more,
          },
        ];
      });
      return { query, names: new ActionSubjectNames({ query } as never) };
    };
    const body = (artifactId: unknown, more: object = {}) => ({
      confirm: 'Shop',
      databases: [{ component: 'db', use: 'copy', artifactId, ...more }, null],
    });
    const whereIt = async (
      action: string,
      asked: unknown,
      { names } = known(),
    ) => targetIn(await names.told(action, binding, asked));

    it('is told where it goes by name, whatever it says of that itself', async () => {
      expect(await whereIt(MAKES, { cluster: 'x', goesTo: 'x' })).toEqual({
        cluster: 'milan',
        project: 'Shop',
        isAway: false,
        isOtherProject: false,
      });
      expect(await whereIt(MAKES, null)).toMatchObject({ cluster: 'milan' });
      expect(
        await whereIt(CLONES, { clusterId: PARIS, projectId: OTHER }),
      ).toEqual({
        cluster: 'paris',
        project: 'Two',
        isAway: true,
        isOtherProject: true,
      });
      expect(
        await whereIt(CLONES, { clusterId: PARIS.toUpperCase() }),
      ).toMatchObject({ cluster: 'paris' });
      const unknown = '0b0c0d0e-0000-4000-8000-0000000000ff';
      expect(await whereIt(CLONES, { clusterId: unknown })).toMatchObject({
        cluster: unknown,
      });
    });

    it('takes the project of the way it was asked in, where the request has none to say', async () => {
      const said = { clusterId: PARIS, projectId: OTHER };
      expect(await whereIt(MAKES, said)).toEqual({
        cluster: 'paris',
        project: 'Shop',
        isAway: true,
        isOtherProject: false,
      });
      for (const action of [REPLACES, AGAIN]) {
        expect(await whereIt(action, said)).toEqual({
          cluster: 'milan',
          project: 'Shop',
          isAway: false,
          isOtherProject: false,
        });
      }
      for (const action of [CLONES, `${BASE}/clone`]) {
        expect(await whereIt(action, said)).toMatchObject({ project: 'Two' });
      }
    });

    it('goes where the copy is already, once there is one', async () => {
      for (const action of [REPLACES, AGAIN]) {
        expect(
          await whereIt(action, { clusterId: MILAN }, known({ to: PARIS })),
        ).toMatchObject({ cluster: 'paris', isAway: true });
        expect(
          await whereIt(action, {}, known({ from: null, stackId: null })),
        ).toMatchObject({ cluster: 'milan', isAway: null });
      }
    });

    it('comes with when its backups were taken, whatever the request says of that', async () => {
      const told = await known().names.told(
        MAKES,
        binding,
        body(ID, { takenAt: '2030-01-01T00:00:00Z' }),
      );
      expect(told).toMatchObject({
        confirm: 'Shop',
        databases: [{ artifactId: ID, takenAt: at.toISOString() }, null],
      });
    });

    it('is told of which parts it copies Flui does not recognise the files, whatever the request says', async () => {
      const { names } = known();
      const asked = ['db', 'files', 'web'].map((component) => ({
        component,
        use: 'copy',
        isUnknown: component !== 'files',
      }));
      const databases = [...asked, { component: 'files', use: 'empty' }];
      expect(await names.told(MAKES, binding, { databases })).toMatchObject({
        databases: [
          { component: 'db', use: 'copy' },
          { component: 'files', use: 'copy', isUnknown: true },
          { component: 'web', use: 'copy' },
          { component: 'files', use: 'empty' },
        ],
      });
      const told = (await names.told(MAKES, binding, { databases })) as {
        databases: object[];
      };
      expect(told.databases.map((c) => 'isUnknown' in c)).toEqual([
        false,
        true,
        false,
        false,
      ]);
    });

    it('is not told when a backup of something else was taken', async () => {
      const { names, query } = known();
      expect(
        await names.told(MAKES, binding, body(ID, { component: 'cache' })),
      ).toMatchObject({ databases: [{ takenAt: null }, null] });
      const [, args] = query.mock.calls.find(([sql]) =>
        sql.includes('backup_artifacts'),
      );
      expect(args).toEqual([[ID], ID]);
    });

    it('is told so when its backups are not known', async () => {
      const { query, names } = known();
      expect(await names.told(MAKES, binding, body(OTHER))).toMatchObject({
        databases: [{ takenAt: null }, null],
      });
      query.mockClear();
      const lied = { takenAt: '2030-01-01T00:00:00Z' };
      for (const id of ["x'; drop", 7]) {
        expect(await names.told(MAKES, binding, body(id, lied))).toMatchObject({
          databases: [{ takenAt: null }, null],
        });
      }
      const [none] = (
        (await names.told(MAKES, binding, body(undefined, lied))) as {
          databases: object[];
        }
      ).databases;
      expect(none).not.toHaveProperty('takenAt');
      expect(
        query.mock.calls.filter(([sql]) => sql.includes('backup_artifacts')),
      ).toEqual([]);
    });

    it('is not looked up for anything else', async () => {
      const { query, names } = known();
      const asked = body(ID);
      const other = 'PATCH /applications/:id';
      expect(await names.told(other, binding, asked)).toBe(asked);
      await names.assertDataSaid(other, binding, {});
      expect(query).not.toHaveBeenCalled();
    });

    it('is not asked about when it cannot be read', async () => {
      const down = new ActionSubjectNames({
        query: () => Promise.reject(new Error('down')),
      } as never);
      const unread = 'could not read which data this would copy';
      await expect(down.told(MAKES, binding, body(ID))).rejects.toThrow(unread);
      await expect(down.assertDataSaid(MAKES, binding, {})).rejects.toThrow(
        unread,
      );
      await expect(down.told(`${BASE}/clone`, binding, {})).rejects.toThrow(
        'could not read where this copy would go',
      );
    });

    it('is refused before anybody is asked when it goes to another cluster and does not say which data', async () => {
      const said = (
        action: string,
        asked: unknown,
        { names } = known(),
      ): Promise<string> =>
        names.assertDataSaid(action, binding, asked).then(
          () => 'asked',
          (e) => `${e.getStatus()}`,
        );
      for (const none of [{}, { databases: [] }, { databases: null }]) {
        const away = { ...none, clusterId: PARIS };
        expect(await said(MAKES, none)).toBe('asked');
        expect(await said(MAKES, away)).toBe('400');
        expect(await said(CLONES, away)).toBe('400');
        expect(await said(REPLACES, none, known({ to: PARIS }))).toBe('400');
      }
      const before = [{ component: 'db', use: 'copy', artifactId: ID }];
      expect(await said(AGAIN, {}, known({ to: PARIS }, before))).toBe('asked');
      expect(await said(AGAIN, {}, known({ to: PARIS }))).toBe('400');
      expect(await said(AGAIN, {}, known({ from: null }))).toBe('asked');
    });

    it('is refused before anybody is asked when no choice like that is ever taken', async () => {
      const said = (action: string, databases: unknown, more: object = {}) =>
        known({ to: PARIS }, [{ component: 'db', use: 'copy' }])
          .names.assertDataSaid(action, binding, { databases, ...more })
          .then(
            () => 'asked',
            (e) => `${e.getStatus()} ${e.message}`,
          );
      const db = { component: 'db', use: 'copy' };
      const empty = { component: 'cache', use: 'empty' };
      for (const action of [REPLACES, AGAIN]) {
        expect(await said(action, [empty, db])).toMatch(
          /^400 .*from a backup only/,
        );
        for (const more of [{ artifactId: ID }, { fresh: true }]) {
          const from = { ...db, from: 'backup', ...more };
          expect(await said(action, [empty, from])).toBe('asked');
        }
      }
      const away = { clusterId: PARIS };
      expect(await said(MAKES, [db], away)).toMatch(/^400 .*a backup only/);
      expect(await said(CLONES, [db], away)).toMatch(/^400 .*a backup only/);
      for (const action of [MAKES, CLONES, REPLACES, AGAIN]) {
        const open = [{ ...db, from: 'backup' }];
        expect(await said(action, open)).toMatch(/^400 .*which backup "db"/);
        for (const none of [null, 'db', 7]) {
          expect(await said(action, [none])).toMatch(/^400 .*is no choice/);
        }
      }
      const here = known().names.assertDataSaid(MAKES, binding, {
        databases: [db],
      });
      await expect(here).resolves.toBeUndefined();
    });
  });

  describe('an instance that goes on', () => {
    const RETRY = 'POST /projects/:projectId/stack-instances/:instanceId/retry';
    const UPDATE = 'PATCH /projects/:projectId/stack-instances/:instanceId';
    const PREVIEW =
      'POST /projects/:projectId/stacks/:stackId/previews/pull-requests';
    const JOB = '0b0c0d0e-0000-4000-8000-000000000011';
    const binding = { projectId: ID, instanceId: ID };
    const ROW = {
      asked: { at: '2026-12-20T09:00:00.000Z', generation: 2 },
      renewed: 1,
      real: null as object | null,
      fresh: { generation: 2, of: { db: { jobId: JOB }, cache: {} } },
    };
    const over = (row: object | null) => {
      const query = jest.fn(async (sql: string, _args: unknown[]) => {
        if (sql.includes('"backup_jobs"')) {
          return [
            { jobId: JOB, id: ID, takenAt: new Date('2026-12-20T10:00:00Z') },
          ];
        }
        if (sql.includes('AS fresh')) return row ? [row] : [];
        if (sql.includes('"originKey"')) return [{ id: ID }];
        return [{ name: 'Shop (a1b2)' }];
      });
      return { query, names: new ActionSubjectNames({ query } as never) };
    };

    it('names the new backup that was taken for it meanwhile, and asks every time', async () => {
      const { names, query } = over(ROW);
      expect((await names.label(RETRY, binding)).instanceId).toBe(
        'Shop (a1b2) (with the data of "db" from the backup that was taken for it on 2026-12-20 10:00:00 UTC)',
      );
      expect(await names.holdsRealData(RETRY, binding)).toBe(true);
      const [, args] = query.mock.calls.find(([sql]) =>
        sql.includes('"backup_jobs"'),
      );
      expect(args).toEqual([[JOB], ROW.asked.at]);
      const [{ id }] = await names.alsoTaken(RETRY, binding);
      expect(id).toContain(ID);
    });

    const VERSIONS = {
      versions: [{ component: 'api', from: 'commit', ref: 'abc1234' }],
    };

    it('names it for a new version too, and not for another end', async () => {
      const { names, query } = over(ROW);
      expect((await names.label(UPDATE, binding, VERSIONS)).instanceId).toMatch(
        /^Shop \(a1b2\) \(with the data of "db" from the backup .* on 2026-12-20/,
      );
      expect(await names.holdsRealData(UPDATE, binding, VERSIONS)).toBe(true);
      query.mockClear();
      for (const end of [{ expiresAt: '2026-12-30T00:00:00Z' }, {}, null]) {
        expect(await names.alsoTaken(UPDATE, binding, end)).toEqual([]);
        expect(await names.holdsRealData(UPDATE, binding, end)).toBe(false);
      }
      expect(query).not.toHaveBeenCalled();
    });

    it('names it for the preview of a pull request that has one already', async () => {
      const { names, query } = over(ROW);
      const there = { projectId: ID, stackId: ID };
      expect((await names.label(PREVIEW, there, { number: 42 })).stackId).toBe(
        'Shop (a1b2) (with the data of "db" from the backup that was taken for it on 2026-12-20 10:00:00 UTC)',
      );
      expect(await names.holdsRealData(PREVIEW, there, { number: '42' })).toBe(
        true,
      );
      const args = query.mock.calls.flatMap(([sql, of]) =>
        sql.includes('"originKey"') ? [of] : [],
      );
      expect(args).toEqual([
        [ID, 'pull-request:%:42'],
        [ID, 'pull-request:%:42'],
      ]);
    });

    it.each([
      ['no data was asked for', { ...ROW, asked: null }],
      ['nothing new was asked for', { ...ROW, fresh: null }],
      [
        'it was for an earlier request',
        { ...ROW, renewed: 3, asked: { ...ROW.asked, generation: 3 } },
      ],
      [
        'its data is there',
        { ...ROW, renewed: 2, real: { generation: 2, state: 'ready' } },
      ],
      [
        'what was asked is over',
        { ...ROW, renewed: 2, real: { generation: 1, state: 'ready' } },
      ],
      [
        'what was copied goes, or went',
        { ...ROW, renewed: 2, real: { generation: 2, state: 'clearing' } },
      ],
      ['it is gone', null],
    ])('says nothing of one when %s', async (_when, row) => {
      const { names } = over(row);
      for (const action of [RETRY, UPDATE]) {
        expect(await names.alsoTaken(action, binding, VERSIONS)).toEqual([]);
        expect(await names.holdsRealData(action, binding, VERSIONS)).toBe(
          false,
        );
      }
    });

    it('says it too when its data has to be loaded again', async () => {
      const real = { generation: 2, state: 'copying' };
      const { names } = over({ ...ROW, renewed: 2, real });
      expect(await names.alsoTaken(RETRY, binding)).toHaveLength(1);
    });

    it('is asked about, and then refused, when that cannot be read', async () => {
      const down = new ActionSubjectNames({
        query: () => Promise.reject(new Error('down')),
      } as never);
      expect(await down.holdsRealData(RETRY, binding)).toBe(true);
      await expect(down.alsoTaken(RETRY, binding)).rejects.toThrow(
        'could not read',
      );
    });
  });

  it('never queries with something that is not an id', async () => {
    const query = jest.fn();
    const names = new ActionSubjectNames({ query } as never);
    await names.label('DELETE /applications/:id/install', { id: "x'; drop" });
    await names.label('DELETE /app-migrations/:id', { id: ID });
    expect(query).not.toHaveBeenCalled();
  });

  it('knows a permanent copy that holds data of the original, and takes one it cannot read for one', async () => {
    const RETRY = 'POST /projects/:projectId/stacks/:stackId/cloning/retry';
    const answers = (rows: unknown) => {
      const query = jest.fn(async () => {
        if (rows instanceof Error) throw rows;
        return rows;
      });
      return { query, names: new ActionSubjectNames({ query } as never) };
    };
    const binding = { projectId: ID, stackId: ID };
    const held = answers([{ held: true }]);
    await expect(held.names.holdsRealData(RETRY, binding)).resolves.toBe(true);
    expect(held.query).toHaveBeenCalledWith(expect.any(String), [ID]);
    await expect(
      answers([{ held: false }]).names.holdsRealData(RETRY, binding),
    ).resolves.toBe(false);
    await expect(
      answers(new Error('down')).names.holdsRealData(RETRY, binding),
    ).resolves.toBe(true);

    const other = answers([{ held: true }]);
    await expect(
      other.names.holdsRealData('PATCH /applications/:id', { id: ID }),
    ).resolves.toBe(false);
    expect(other.query).not.toHaveBeenCalled();
  });

  describe('and a backup by when it was made', () => {
    const BACKUP = '1b1d3a5e-0c0f-4d0e-9a51-1c8a3f6f0a11';
    const action = 'DELETE /applications/:id/volume-backups/:backupId';
    const reading = (backup: object[]) => ({
      query: jest.fn(async (sql: string) =>
        sql.includes('backup_artifacts') ? backup : [{ name: 'shop' }],
      ),
    });

    it('with the volume it holds', async () => {
      const names = new ActionSubjectNames(
        reading([
          { createdAt: new Date('2026-12-14T03:00:12Z'), volumeName: 'data' },
        ]) as never,
      );
      await expect(
        names.label(action, { id: ID, backupId: BACKUP }),
      ).resolves.toEqual({
        id: 'shop',
        backupId: 'made on 14 December 2026 at 03:00 UTC (data)',
      });
    });

    it('and keeps the id of one that is no longer there', async () => {
      const names = new ActionSubjectNames(reading([]) as never);
      await expect(
        names.label(action, { id: ID, backupId: BACKUP }),
      ).resolves.toEqual({ id: 'shop', backupId: BACKUP });
    });
  });
});

describe('a request that opens instances to anybody', () => {
  const PREVIEWS = 'PUT /projects/:projectId/stacks/:stackId/previews';
  const MAKES = 'POST /projects/:projectId/stacks/:stackId/instances';
  const on = { projectId: ID, stackId: ID };
  const names = (open: boolean, shared: object[] = []) =>
    new ActionSubjectNames({
      query: async (sql: string) =>
        sql.includes('instanceDefaults')
          ? [{ open, shared }]
          : [{ name: 'shop' }],
    } as never);

  it('says it of the previews that are turned on, and of nothing else', async () => {
    const said = async (body: object, open = true, shared: object[] = []) =>
      (await names(open, shared).label(PREVIEWS, on, body))?.stackId;
    for (const body of [{ create: true }, { recreate: true, comment: false }]) {
      expect(await said(body)).toBe(
        'shop (with instances that anybody who has an address can open, without a sign-in)',
      );
      expect(await said(body, false)).toBe('shop');
    }
    expect(await said({ remove: true, create: false })).toBe('shop');
    expect(await said({ create: true }, true, [{ name: 'mail' }])).toContain(
      'unless they share an application with it',
    );
  });

  it('names what they would use of the original through one', async () => {
    const shared = [{ name: 'mail' }, { name: 'auth' }];
    const said = async (body: object, of = shared) =>
      (await names(false, of).label(MAKES, on, body))?.stackId;
    expect(await said({ signIn: false })).toBe(
      'shop (with "mail" of the original and "auth" of the original, which anybody who opens it uses through it)',
    );
    expect(
      await said({
        signIn: false,
        dependencyChoices: [{ name: 'auth', applicationId: ID }],
      }),
    ).toContain('"mail" of the original and what was chosen for "auth"');
    expect(await said({ signIn: false }, [])).toBe('shop');
    for (const body of [{}, { signIn: true }]) {
      expect(await said(body)).toBe('shop');
    }
  });

  it('says nothing of a stack that is not in the project it is asked under', async () => {
    const query = jest.fn(async (sql: string, given: string[]) =>
      sql.includes('instanceDefaults')
        ? given[1] === ID
          ? [{ open: true, shared: [{ name: 'secret-crm' }] }]
          : []
        : [{ name: 'shop' }],
    );
    const under = async (projectId: string) =>
      (
        await new ActionSubjectNames({ query } as never).label(
          MAKES,
          { projectId, stackId: ID },
          { signIn: false },
        )
      )?.stackId;
    expect(await under(ID)).toContain('secret-crm');
    expect(await under(ID.replace(/.$/, '0'))).not.toContain('secret-crm');
  });

  it('counts them in what a person says yes to', async () => {
    const ids = async (open: boolean, shared: object[], action = PREVIEWS) =>
      (
        await names(open, shared).alsoTaken(action, on, {
          create: true,
          signIn: false,
        })
      ).map((t) => t.id);
    expect(await ids(true, [])).toHaveLength(1);
    expect(await ids(false, [])).toEqual([]);
    expect(await ids(false, [{ name: 'mail' }], MAKES)).not.toEqual(
      await ids(false, [{ name: 'auth' }], MAKES),
    );
  });

  it('asks nobody when it cannot be read', async () => {
    const broken = new ActionSubjectNames({
      query: async () => {
        throw new Error('down');
      },
    } as never);
    await expect(
      broken.alsoTaken(PREVIEWS, on, { create: true }),
    ).rejects.toThrow('Nobody was asked');
  });
});

describe('what a yes covers beyond its arguments', () => {
  const RETRY = 'POST /projects/:projectId/stacks/:stackId/cloning/retry';
  const on = { projectId: ID, stackId: ID };
  const reading = (rows: object[]) => {
    const query = jest.fn(async () => rows);
    return { query, names: new ActionSubjectNames({ query } as never) };
  };

  it('is the data of the original, when the copy has come to hold it', async () => {
    const covered = (held: boolean) =>
      reading([{ held }]).names.covered(RETRY, on);
    expect(await covered(true)).toEqual(['real data']);
    expect(await covered(false)).toEqual([]);
  });

  it('is what goes with a removal, whatever the order it is read in', async () => {
    const REMOVES = 'DELETE /applications/:id';
    const covered = (ids: string[]) => {
      const query = async (sql: string) =>
        sql.includes('application_services')
          ? ids.map((id) => ({ id, name: id, block: 'postgresql' }))
          : [];
      return new ActionSubjectNames({ query } as never).covered(REMOVES, {
        id: ID,
      });
    };
    expect(await covered(['b', 'a'])).toEqual(['a', 'b']);
    expect(await covered(['a'])).toEqual(['a']);
  });

  it('is nothing for an action that names all it does, and nothing is read', async () => {
    const { names, query } = reading([]);
    expect(
      await names.covered('POST /applications/:id/deploy', { id: ID }),
    ).toEqual([]);
    expect(names.dependsOnWhatIsThere('POST /applications/:id/deploy')).toBe(
      false,
    );
    expect(query).not.toHaveBeenCalled();
  });
});

describe('the resource of a request, under its name', () => {
  const target = { id: ID, name: 'my-api' };

  it('is named whichever parameter of the route carries it', () => {
    expect(withNameOf(target, { appId: ID, jobId: 'j-1' })).toEqual({
      appId: 'my-api',
      jobId: 'j-1',
    });
  });

  it('keeps the id when there is no name to give', () => {
    expect(withNameOf({ id: ID }, { appId: ID })).toEqual({ appId: ID });
    expect(withNameOf(undefined, { appId: ID })).toEqual({ appId: ID });
  });
});
