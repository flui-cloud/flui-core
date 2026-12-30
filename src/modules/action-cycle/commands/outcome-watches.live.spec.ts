import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { ActionSubjectNames } from '../action-subject-names';
import { targetIn } from '../copy-target.core';
import { stateFrom } from '../stack-state.core';
import { StackStateReader } from '../stack-state.reader';
import { OutcomeWatchesService } from './outcome-watches.service';

/** The statements are written by hand, so only the real tables can vouch for them. */
const url = process.env.FLUI_COMMANDS_PG_URL;
const live = url ? describe : describe.skip;

live('outcome watches on Postgres', () => {
  let db: DataSource;
  let watches: OutcomeWatchesService;
  const commandId = randomUUID();
  const since = new Date(Date.now() - 1000);

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url,
      extra: { max: 1 },
    }).initialize();
    await db.query('BEGIN');
    // Parents are left out: what is read here is the row itself.
    await db.query('SET LOCAL session_replication_role = replica');
    watches = new OutcomeWatchesService(db, {} as never);
  });

  afterAll(async () => {
    await db?.query('ROLLBACK');
    await db?.destroy();
  });

  const valueFor = (type: string, first: string | null): unknown => {
    if (first) return first;
    if (type === 'uuid') return randomUUID();
    if (/int|numeric|float/.test(type)) return 1;
    if (type.includes('json')) return '{}';
    if (type.includes('timestamp')) return new Date();
    return randomUUID().slice(0, 8);
  };

  /** A row with a value for every column that insists on one. */
  const insert = async (table: string, row: Record<string, unknown>) => {
    const required: { name: string; type: string; first: string | null }[] =
      await db.query(
        `SELECT c.column_name AS name, c.udt_name AS type,
                (SELECT e.enumlabel FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
                  WHERE t.typname = c.udt_name ORDER BY e.enumsortorder LIMIT 1) AS first
           FROM information_schema.columns c
          WHERE c.table_name = $1 AND c.is_nullable = 'NO' AND c.column_default IS NULL`,
        [table],
      );
    const all: Record<string, unknown> = {
      id: randomUUID(),
      ...Object.fromEntries(
        required.map(({ name, type, first }) => [name, valueFor(type, first)]),
      ),
      ...row,
    };
    const names = Object.keys(all);
    const columns = names.map((name) => `"${name}"`).join(', ');
    const places = names.map((_, i) => `$${i + 1}`).join(', ');
    await db.query(
      `INSERT INTO ${table} (${columns}) VALUES (${places})`,
      Object.values(all),
    );
    return all.id as string;
  };

  it('follows a release from the build to the start', async () => {
    const id = await insert('applications', { name: 'shop' });
    const look = () =>
      watches.look('release', {
        args: undefined,
        result: { applicationId: id },
        since,
        commandId,
      });
    expect(await look()).toMatchObject({ state: 'waiting' });

    const build = await insert('app_builds', {
      applicationId: id,
      status: 'COMPLETED',
    });
    expect((await look()).says).toContain('The build is done');

    await insert('infrastructure_operations', {
      resourceId: id,
      operationType: 'deploy_application',
      status: 'COMPLETED',
      metadata: JSON.stringify({ buildId: build }),
    });
    expect(await look()).toMatchObject({
      state: 'succeeded',
      says: 'It is running.',
    });
  });

  it('reads where each copy and instance of a stack goes', async () => {
    const [milan, paris] = [
      await insert('infrastructure_clusters', { name: 'milan' }),
      await insert('infrastructure_clusters', { name: 'paris' }),
    ];
    const [shop, lab] = [
      await insert('projects', { name: 'Shop' }),
      await insert('projects', { name: 'Lab' }),
    ];
    const stackId = await insert('stacks', {
      projectId: shop,
      clusterId: milan,
      previews: JSON.stringify({ clusterId: paris }),
    });
    const copyId = await insert('stacks', {
      projectId: lab,
      clusterId: milan,
      cloning: JSON.stringify({ from: { stackId } }),
    });
    const instanceId = await insert('stack_instances', {
      stackId,
      projectId: shop,
      clusterId: paris,
    });
    const names = new ActionSubjectNames(db);
    const goes = async (action: string, body: object = {}, id = stackId) => {
      const of = { projectId: shop, stackId: id, instanceId };
      const [verb, path] = action.split(' ');
      const route = `${verb} /projects/:projectId/${path}`;
      const target = targetIn(await names.told(route, of, body));
      return (
        target && [
          target.project,
          target.cluster,
          target.isOtherProject,
          target.isAway,
        ]
      );
    };
    const STACK = 'stacks/:stackId';
    const there = { clusterId: paris };
    expect(await goes(`POST ${STACK}/instances`)).toEqual([
      'Shop',
      'milan',
      false,
      false,
    ]);
    for (const asked of [
      goes(`POST ${STACK}/instances`, there),
      goes(`POST ${STACK}/instances/from-production`, there),
      goes(`PUT ${STACK}/previews`, { ...there, create: true }),
      goes(`POST ${STACK}/previews/pull-requests`),
      goes('POST stack-instances/:instanceId/recreate-from-production'),
    ]) {
      expect(await asked).toEqual(['Shop', 'paris', false, true]);
    }
    const lent = { projectId: lab };
    for (const asked of [
      goes(`POST ${STACK}/clone`, lent),
      goes(`POST ${STACK}/clone/from-production`, lent),
      goes(`POST ${STACK}/cloning/retry-from-production`, {}, copyId),
    ]) {
      expect(await asked).toEqual(['Lab', 'milan', true, false]);
    }
    await db.query(`UPDATE stacks SET "forkPreviews" = '{}' WHERE id = $1`, [
      stackId,
    ]);
    expect(await goes(`POST ${STACK}/previews/pull-requests`)).toBeUndefined();
    await insert('stack_instances', {
      stackId,
      projectId: shop,
      clusterId: paris,
      originKey: 'pull-request:900:7',
    });
    expect(
      await goes(`POST ${STACK}/previews/pull-requests`, { number: 7 }),
    ).toEqual(['Shop', 'paris', false, true]);
  });

  it('reads what is there that decides what a request about a stack does', async () => {
    const projectId = await insert('projects', { name: 'Shop' });
    const stackId = await insert('stacks', {
      projectId,
      previews: JSON.stringify({
        onForcePush: 'recreate',
        lastBackup: true,
        removeAfterHours: 24,
      }),
      forkPreviews: '{}',
      cloning: JSON.stringify({
        realData: { databases: [{ component: 'db', use: 'empty' }] },
      }),
    });
    const instanceId = await insert('stack_instances', {
      stackId,
      projectId,
      originKey: 'pull-request:900:7',
      origin: JSON.stringify({ pullRequest: { repository: 'acme/shop' } }),
      realData: JSON.stringify({ generation: 1 }),
      state: 'ready',
      expiresAt: new Date('2027-01-10T10:00:00Z'),
    });
    // The copy itself is read by the entities, which need no statement of their own.
    const states = new StackStateReader(db, {} as never, {} as never);
    const of = async (route: string, body: object, project = projectId) => {
      const read = await states.of(
        route.replace(' ', ' /projects/:projectId/'),
        { projectId: project, stackId, instanceId },
        body,
      );
      return read ? stateFrom([read]) : null;
    };
    const ENDS = 'PATCH stack-instances/:instanceId';
    const body = { expiresAt: '2027-01-01' };
    expect(await of(ENDS, body)).toEqual({
      endsAt: '2027-01-10T10:00:00.000Z',
      lastBackup: true,
    });
    expect(await of(ENDS, body, randomUUID())).toBeNull();
    const SETS = 'PUT stacks/:stackId/previews';
    expect(await of(SETS, { remove: true })).toEqual({
      lastBackup: true,
      stopsLastBackup: false,
      losesKept: false,
      removeAfterHours: 24,
      forks: false,
    });
    const losesKept = async () => (await of(SETS, {})).losesKept;
    expect(await losesKept()).toBe(false);
    await db.query(
      `UPDATE stack_instances SET "expiresAt" = now() - interval '1 minute' WHERE id = $1`,
      [instanceId],
    );
    expect(await losesKept()).toBe(true);
    const leaves = (left: object) =>
      db.query(
        `UPDATE stack_instances SET "dataWanted" = jsonb_build_object('leaves', $2::jsonb) WHERE id = $1`,
        [instanceId, JSON.stringify(left)],
      );
    const longAgo = '2026-01-01T00:00:00.000Z';
    await leaves({ at: longAgo, auto: true });
    expect(await losesKept()).toBe(true);
    await leaves({ at: longAgo, by: 'u1' });
    expect(await losesKept()).toBe(false);
    await leaves({ at: new Date().toISOString(), auto: true });
    expect(await losesKept()).toBe(false);
    expect(await of('DELETE stacks/:stackId/previews/forks', {})).toEqual({
      removesClosed: false,
    });
    expect(await of('PUT stacks/:stackId/instance-defaults', {})).toEqual({
      network: null,
    });
    expect(
      await of('POST stacks/:stackId/cloning/retry-from-production', {}),
    ).toEqual({ startsEmpty: true });
    expect(
      await of('POST stacks/:stackId/previews/pull-requests', { number: 7 }),
    ).toEqual({
      shares: [],
      reachesOut: false,
      losesRewritten: false,
      forks: true,
      clusterId: expect.any(String),
    });
  });

  it('follows every operation of a command', async () => {
    const question = { args: undefined, result: {}, since, commandId };
    await insert('infrastructure_operations', {
      commandId,
      status: 'COMPLETED',
    });
    const operationId = await insert('infrastructure_operations', {
      commandId,
      status: 'FAILED',
      errorMessage: 'no room',
      resourceName: 'cache',
    });
    expect(await watches.look('operations', question)).toMatchObject({
      state: 'failed',
      says: 'cache: no room',
    });
    expect(
      await watches.look('storage-growth', { ...question, operationId }),
    ).toMatchObject({ state: 'failed' });
  });

  it('reads the state of a route and of a certificate', async () => {
    const endpointId = await insert('app_endpoints', {
      reconciliationStatus: 'IN_SYNC',
      lastReconciliationAt: new Date(),
      fqdn: 'shop.example.test',
    });
    expect(
      await watches.look('route', {
        args: { params: { endpointId } } as never,
        result: undefined,
        since,
        commandId,
      }),
    ).toMatchObject({ state: 'succeeded' });
    const id = await insert('san_certificates', { status: 'valid' });
    expect(
      await watches.look('san-certificate', {
        args: undefined,
        result: { id },
        since,
        commandId,
      }),
    ).toMatchObject({ state: 'succeeded' });
  });
});
