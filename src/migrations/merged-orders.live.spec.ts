import { randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';
import { migrations } from './index';

/**
 * Temporary instances (071–096, 110) and Workspaces (100–190) were written apart,
 * and an installation may have the second without the first. From 191 on they
 * were written on top of both. Point
 * `FLUI_COMMANDS_PG_URL` at a throwaway database: this makes two of its own.
 */
const url = process.env.FLUI_COMMANDS_PG_URL;
const live = url ? describe : describe.skip;

const numberOf = (m: { name: string }) => Number(m.name.slice(-13)) % 1000;
const isBetween = (from: number, to: number) => (m: { name: string }) =>
  Number(m.name.slice(-13)) > 1_790_000_000_000 &&
  numberOf(m) >= from &&
  numberOf(m) <= to;
const VOUCHED = isBetween(110, 110);
const instances = migrations.filter((m) => isBetween(71, 99)(m) || VOUCHED(m));
const workspaces = migrations.filter(
  (m) => isBetween(100, 190)(m) && !VOUCHED(m),
);
const after = migrations.filter(isBetween(191, 999));
const base = migrations.filter(
  (m) => ![...instances, ...workspaces, ...after].includes(m),
);
const names = (list: { name: string }[]) => list.map(({ name }) => name);

const SHAPE = {
  columns: `SELECT table_name, column_name, udt_name, data_type, character_maximum_length, is_nullable, column_default
    FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`,
  indexes: `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`,
  constraints: `SELECT conrelid::regclass::text AS of, conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`,
  enums: `SELECT t.typname, array_agg(e.enumlabel ORDER BY e.enumsortorder)::text AS labels
    FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid GROUP BY 1 ORDER BY 1`,
  triggers: `SELECT tgrelid::regclass::text AS of, tgname, pg_get_triggerdef(oid) AS def
    FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2`,
  functions: `SELECT p.proname, p.prosrc FROM pg_proc p
    LEFT JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
    WHERE p.pronamespace = 'public'::regnamespace AND d.objid IS NULL ORDER BY 1`,
};

live('the migrations of both lines on Postgres', () => {
  let server: DataSource;
  const made: string[] = [];

  const connect = (at: string, list: typeof migrations) =>
    new DataSource({
      type: 'postgres',
      url: at,
      migrations: list,
      migrationsTransactionMode: 'all',
    }).initialize();

  const migrate = async (at: string, list: typeof migrations) => {
    const db = await connect(at, list);
    try {
      return names(await db.runMigrations());
    } finally {
      await db.destroy();
    }
  };

  const shapeOf = async (at: string) => {
    const db = await connect(at, []);
    try {
      const read = Object.entries(SHAPE).map(
        async ([part, sql]) => [part, await db.query(sql)] as const,
      );
      return Object.fromEntries(await Promise.all(read));
    } finally {
      await db.destroy();
    }
  };

  const empty = async () => {
    const name = `flui_order_${randomBytes(4).toString('hex')}`;
    await server.query(`CREATE DATABASE "${name}"`);
    made.push(name);
    const at = new URL(url);
    at.pathname = `/${name}`;
    return at.toString();
  };

  beforeAll(async () => {
    server = await connect(url, []);
  });

  afterAll(async () => {
    for (const name of made) {
      await server.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
    await server.destroy();
  });

  it('leave the same database whichever line it had first', async () => {
    const [stacksFirst, workspacesFirst] = [await empty(), await empty()];
    for (const at of [stacksFirst, workspacesFirst]) {
      expect(await migrate(at, base)).toEqual(names(base));
    }

    expect(await migrate(stacksFirst, [...base, ...instances])).toEqual(
      names(instances),
    );
    expect(await migrate(stacksFirst, migrations)).toEqual(
      names([...workspaces, ...after]),
    );

    expect(await migrate(workspacesFirst, [...base, ...workspaces])).toEqual(
      names(workspaces),
    );
    expect(await migrate(workspacesFirst, migrations)).toEqual(
      names([...instances, ...after]),
    );

    const [one, other] = [
      await shapeOf(stacksFirst),
      await shapeOf(workspacesFirst),
    ];
    for (const part of Object.keys(SHAPE)) {
      expect(other[part]).toEqual(one[part]);
    }
    expect(one.columns.length).toBeGreaterThan(1000);
    expect(await migrate(workspacesFirst, migrations)).toEqual([]);
  }, 300_000);
});
