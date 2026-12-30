import {
  DumpFamily,
  MARIADB_CREDENTIALS,
  POSTGRES_CREDENTIALS,
} from '../../backups/services/logical-dump.util';
import { ONLY_ITS_OWN } from '../../backups/services/logical-dump-description.util';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import {
  COMPONENT_DATA_FACTS,
  componentFactsKey,
} from '../../data-capabilities/component-facts';
import type { CatalogDbEngine } from '../../catalog/interfaces/catalog-manifest.interface';
import {
  DB_ENGINE_LABEL,
  ENGINE_PROFILES,
  detectEngineFromImage,
} from '../../database-console/engine/engine-profile';

/** Where the files of a job are, read-only. */
export const FILES = '/flui';

export type StepFiles = Record<string, string | Buffer>;

/** ClickHouse is installed without its engine declared, and is one all the same. */
type Engine = CatalogDbEngine | 'clickhouse';

const factsOf = ({ labels }: Pick<ApplicationEntity, 'labels'>) =>
  COMPONENT_DATA_FACTS[componentFactsKey(labels) ?? ''];

export const engineOf = (
  app: Pick<ApplicationEntity, 'labels' | 'imageRef'>,
): Engine | null =>
  (app.labels?.[DB_ENGINE_LABEL] as CatalogDbEngine) ??
  detectEngineFromImage(app.imageRef) ??
  (factsOf(app)?.store === 'clickhouse' ? 'clickhouse' : null);

/** Runs no code of the stack: a database or a broker, as its image came. */
export const isStore = (
  app: Pick<ApplicationEntity, 'labels' | 'imageRef' | 'sourceType'>,
): boolean =>
  app.sourceType !== ApplicationSourceType.GIT_BUILD && !!engineOf(app);

const DATABASE_PORTS = new Set(
  Object.values(ENGINE_PROFILES).map((p) => p.defaultPort),
);

export const onDatabasePort = (port?: number | null): boolean =>
  DATABASE_PORTS.has(port);

/** As far as an address tells: by what it starts with, or by its port. */
export const isDatabaseAddress = (address: string): boolean =>
  /^(postgres|mysql|mariadb|redis|valkey|mongodb)[a-z+]*:/i.test(address) ||
  onDatabasePort(Number(/:(\d{1,5})(?:\/|$)/.exec(address)?.[1]));

export const familyOf = (engine: Engine | null): DumpFamily | null => {
  if (engine === 'postgres') return DumpFamily.POSTGRES;
  return engine === 'mariadb' ? DumpFamily.MARIADB : null;
};

/** Stops at the first command that fails. `originals`: keys of the original, by variable, for this command alone. */
export const runFiles = (
  command: string,
  originals: Record<string, string> = {},
): StepFiles => {
  const names = Object.keys(originals);
  return {
    ...Object.fromEntries(names.map((n) => [`original.${n}`, originals[n]])),
    main: [
      'set -e',
      ...names.map(
        (n) =>
          `FLUI_ORIGINAL_${n}="$(cat ${FILES}/original.${n})"; export FLUI_ORIGINAL_${n}`,
      ),
      `${command}\n`,
    ].join('\n'),
  };
};

const PSQL =
  'psql -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -X -q -v ON_ERROR_STOP=1';
const mariadb = (flags = ''): string =>
  `"$CLIENT" -h "$FLUI_DB_HOST" -P "$FLUI_DB_PORT" -u "$U" ${flags}"$DB"`;

/**
 * A database may give its users little time, or have them only read, and a step
 * is none of them. An older server refuses a limit it does not know.
 */
const WITHOUT_LIMITS = [
  'export PGOPTIONS="-c default_transaction_read_only=off -c statement_timeout=0 -c lock_timeout=0 -c idle_in_transaction_session_timeout=0"',
  `LIMITS=$(PGOPTIONS="$PGOPTIONS ${ONLY_ITS_OWN}" ${PSQL} -tA -c "SELECT string_agg(' -c ' || name || '=0', '') FROM pg_settings WHERE name IN ('transaction_timeout', 'idle_session_timeout')")`,
  'PGOPTIONS="$PGOPTIONS$LIMITS"',
];

export const connect = (family: DumpFamily): string[] =>
  family.name === 'postgres'
    ? [
        'set -eu',
        POSTGRES_CREDENTIALS,
        'export PGDATABASE="$D"',
        ...WITHOUT_LIMITS,
      ]
    : [
        'set -eu',
        MARIADB_CREDENTIALS,
        'CLIENT=$(command -v mariadb || command -v mysql)',
      ];

export const sqlFiles = (family: DumpFamily, sql: Buffer): StepFiles => ({
  'input.sql': sql,
  main: [
    ...connect(family),
    family.name === 'postgres'
      ? `${PSQL} -f ${FILES}/input.sql`
      : `${mariadb()} < ${FILES}/input.sql`,
  ].join('\n'),
});

/** In one go on PostgreSQL, so a file that is wrong leaves the database as empty as it was. */
export const loadFiles = (family: DumpFamily, data: Buffer): StepFiles => ({
  input: data,
  main: [
    ...connect(family),
    String.raw`PACKED=$(head -c 2 ${FILES}/input | od -An -tx1 | tr -d ' \n')`,
    // Read whole first: what is cut short would otherwise load in part and pass for good.
    `if [ "$PACKED" = 1f8b ]; then gzip -t < ${FILES}/input; fi`,
    `read_input() { if [ "$PACKED" = 1f8b ]; then gzip -dc < ${FILES}/input; else cat ${FILES}/input; fi; }`,
    ...(family.name === 'postgres'
      ? [
          'if [ "$(read_input | head -c 5)" = PGDMP ]; then',
          '  read_input | pg_restore -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -d "$D" --no-owner --no-acl --single-transaction --exit-on-error',
          'else',
          `  read_input | ${PSQL} --single-transaction -f -`,
          'fi',
        ]
      : [`read_input | ${mariadb()}`]),
  ].join('\n'),
});

export const verifyFiles = (
  family: DumpFamily,
  { sql, expect }: { sql: string; expect: string },
): StepFiles => ({
  'query.sql': sql,
  expect,
  main: [
    ...connect(family),
    family.name === 'postgres'
      ? `GOT=$(${PSQL} -tA -f ${FILES}/query.sql)`
      : `GOT=$(${mariadb('-N -B ')} < ${FILES}/query.sql)`,
    // The answer is data: it is not written down.
    `if [ "$GOT" != "$(cat ${FILES}/expect)" ]; then echo "The database gave another answer than the one in verify.expect." >&2; exit 3; fi`,
  ].join('\n'),
});
