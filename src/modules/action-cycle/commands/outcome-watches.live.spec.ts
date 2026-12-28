import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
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
