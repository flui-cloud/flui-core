import { cryptSetupScript } from '../utils/rclone-crypt.util';
import { DEFINERS_OF_DATABASE, KEEP_RIGHTS } from './logical-dump-mariadb.util';
import { FERRETDB_DUMP } from './logical-dump-ferretdb.util';
import {
  DATABASES,
  POSTGRES_DUMP,
  USER_TABLES,
} from './logical-dump-postgres.util';
import { ONLY_ITS_OWN, PSQL } from './logical-dump-description.util';
import { DOCUMENTS, isBehindFerretDb } from '../utils/restore-entry.util';

export interface DumpFamilySpec {
  name: 'postgres' | 'mariadb' | 'ferretdb';
  /** Written on its backups, when they are not as the tool writes any other. */
  format?: string;
  tool: string;
  extension: string;
  defaultPort: number;
  requiredTools: string[];
  identityScript: string;
  versionScript: string;
  toolVersionScript: string;
}

export const DumpFamily = {
  POSTGRES: {
    name: 'postgres',
    tool: 'pg_dump',
    extension: 'pgdump',
    defaultPort: 5432,
    requiredTools: ['bash', 'pg_dump', 'pg_restore', 'psql'],
    identityScript:
      'printf "%s\\t%s\\n" "${POSTGRES_USER:-postgres}" "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"',
    versionScript: `postgres --version | awk '{print $3}'`,
    toolVersionScript: `pg_dump --version | awk '{print $3}'`,
  },
  MARIADB: {
    name: 'mariadb',
    tool: 'mariadb-dump',
    extension: 'sql.gz',
    defaultPort: 3306,
    requiredTools: ['bash', 'gzip', 'mariadb-dump|mysqldump', 'mariadb|mysql'],
    identityScript:
      'printf "%s\\t%s\\n" "${MARIADB_USER:-${MYSQL_USER:-root}}" "${MARIADB_DATABASE:-${MYSQL_DATABASE:-}}"',
    versionScript: `(mariadbd --version || mysqld --version) 2>/dev/null | head -1 | awk '{print $3}'`,
    toolVersionScript: `(mariadb-dump --version || mysqldump --version) 2>/dev/null | head -1`,
  },
} as const satisfies Record<string, DumpFamilySpec>;

export type DumpFamily = (typeof DumpFamily)[keyof typeof DumpFamily];

/** A PostgreSQL that is dumped as the documents in it, under the same name. */
export const FERRETDB: DumpFamilySpec = {
  ...DumpFamily.POSTGRES,
  name: 'ferretdb',
  format: DOCUMENTS,
  requiredTools: ['bash', 'gzip', 'perl', 'psql'],
};

export const familyOf = (family: DumpFamily, image?: string): DumpFamilySpec =>
  family.name === 'postgres' && isBehindFerretDb(image) ? FERRETDB : family;

/** Where one database's dumps live, relative to the destination prefix. */
export function dumpPrefix(appId: string): string {
  return `dumps/${appId}/`;
}

export function dumpObjectKey(
  appId: string,
  label: string,
  family: DumpFamilySpec,
): string {
  return `${dumpPrefix(appId)}${label}/dump.${family.extension}`;
}

/** What recreates the dumped database's roles, or who its things run as, beside a dump that needs them. */
export function dumpDatabaseKey(appId: string, label: string): string {
  return `${dumpPrefix(appId)}${label}/database.sql`;
}

/** Sortable and safe in an object key: `20260927T134500Z`. */
export function dumpLabel(at: Date): string {
  return at
    .toISOString()
    .replaceAll(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

export function dumpLabelToIso(label: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(label);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
}

export function toolingProbe(family: DumpFamilySpec): string {
  return family.requiredTools
    .map((alternatives) => {
      const checks = alternatives
        .split('|')
        .map((t) => `command -v ${t} >/dev/null 2>&1`)
        .join(' || ');
      return `{ ${checks}; } || echo MISSING:${alternatives.split('|')[0]}`;
    })
    .concat('echo PROBED')
    .join('\n');
}

export const MARIADB_CREDENTIALS = [
  'ROOT_PW="${MARIADB_ROOT_PASSWORD:-${MYSQL_ROOT_PASSWORD:-}}"',
  'if [ -n "$ROOT_PW" ]; then U=root; export MYSQL_PWD="$ROOT_PW"; EXTRA="--routines --triggers --events"',
  'else U="${MARIADB_USER:-${MYSQL_USER:-}}"; export MYSQL_PWD="${MARIADB_PASSWORD:-${MYSQL_PASSWORD:-}}"; EXTRA="--triggers"; fi',
  'DB="${MARIADB_DATABASE:-${MYSQL_DATABASE:-}}"',
  '[ -n "$DB" ] || { echo "no database name in the environment" >&2; exit 1; }',
].join('\n');

export const POSTGRES_CREDENTIALS = [
  'U="${POSTGRES_USER:-postgres}"',
  'D="${POSTGRES_DB:-$U}"',
  'export PGPASSWORD="${POSTGRES_PASSWORD:-}"',
].join('\n');

/**
 * The rules of the network know a new pod a moment after it starts, and until
 * then a database they protect refuses it. A database that refuses only the
 * password has answered. What comes next says why one never does.
 */
const onceItAnswers = (ask: string): string =>
  `for _ in $(seq 1 60); do if ${ask} > /dev/null 2>&1; then break; fi; sleep 1; done`;
export const POSTGRES_ANSWERS = onceItAnswers(
  'pg_isready -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -t 5',
);
export const MARIADB_ANSWERS = [
  'ADMIN=$(command -v mariadb-admin || command -v mysqladmin || true)',
  onceItAnswers(
    '"$ADMIN" --connect-timeout=5 -h "$FLUI_DB_HOST" -P "$FLUI_DB_PORT" -u "$U" ping',
  ),
].join('\n');

/** Reported after the dump and never able to fail it. */
export const MARIADB_CONTENTS = [
  'CLIENT=$(command -v mariadb || command -v mysql)',
  `if HELD=$("$CLIENT" -h "$FLUI_DB_HOST" -P "$FLUI_DB_PORT" -u "$U" -N -B -e "SELECT table_schema, COUNT(*) FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys') GROUP BY table_schema"); then`,
  '  echo "FLUI_DUMP_DATABASE=$DB"',
  String.raw`  echo "FLUI_DUMP_TABLES=$(printf '%s\n' "$HELD" | awk -F'\t' -v d="$DB" '$1 == d { n = $2 } END { print n + 0 }')"`,
  String.raw`  LEFT_OUT=$(printf '%s\n' "$HELD" | awk -F'\t' -v d="$DB" '$1 != "" && $1 != d { printf "%s%s", s, $1; s = ", " }')`,
  '  if [ -n "$LEFT_OUT" ]; then echo "FLUI_DUMP_LEFT_OUT=$LEFT_OUT"; fi',
  'fi',
  `if HELD=$("$CLIENT" -h "$FLUI_DB_HOST" -P "$FLUI_DB_PORT" -u "$U" -N -B -e "SELECT CAST(COALESCE(SUM(data_length + index_length), 0) AS UNSIGNED) FROM information_schema.tables WHERE table_schema = DATABASE()" "$DB"); then echo "FLUI_DUMP_HELD=$HELD"; fi`,
].join('\n');

const CRYPT_SETUP = cryptSetupScript({ rclone: '/flui/rclone' });

/** The image of a database may hold none: the official Debian ones do not. */
const CERTIFICATES = '/flui/ca-certificates.crt';

const REPORT_SIZE = String.raw`echo "FLUI_DUMP_BYTES=$(/flui/rclone size --json "$FLUI_REMOTE" | sed -E 's/.*"bytes":([0-9]+).*/\1/')"`;

/** Over the network, which the server only opens once its first start is over. */
export const answersScript = (family: DumpFamilySpec): string =>
  family.name !== 'mariadb'
    ? `${POSTGRES_CREDENTIALS}\npsql -h 127.0.0.1 -p ${family.defaultPort} -U "$U" -d "$D" -tAc 'SELECT 1' && echo FLUI_ANSWERS`
    : `${MARIADB_CREDENTIALS}\n"$(command -v mariadb || command -v mysql)" -h 127.0.0.1 -P ${family.defaultPort} -u "$U" -e 'SELECT 1' && echo FLUI_ANSWERS`;

const OF_SOMEBODY =
  "table_type = 'BASE TABLE' AND table_schema NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')";

/** How many tables all its databases have, and the bytes of the largest. */
export const holdsScript = (family: DumpFamilySpec): string =>
  family.name === 'mariadb'
    ? [
        'set -e',
        MARIADB_CREDENTIALS,
        `ask() { "$(command -v mariadb || command -v mysql)" -h 127.0.0.1 -P ${family.defaultPort} -u "$U" -N -B -r; }`,
        // Its sizes are of a while ago, and a load that just stopped is not in them.
        "ask <<'SQL' | ask > /dev/null",
        `SELECT CONCAT('ANALYZE LOCAL TABLE \`', REPLACE(table_schema, '\`', '\`\`'), '\`.\`', REPLACE(table_name, '\`', '\`\`'), '\`;') FROM information_schema.tables WHERE ${OF_SOMEBODY};`,
        'SQL',
        "ask <<'SQL'",
        `SELECT COALESCE(SUM(n), 0), COALESCE(MAX(b), 0) FROM (SELECT COUNT(*) n, CAST(SUM(data_length + index_length) AS UNSIGNED) b FROM information_schema.tables WHERE ${OF_SOMEBODY} GROUP BY table_schema) d;`,
        'SQL',
      ].join('\n')
    : [
        'set -e',
        `export FLUI_DB_HOST=127.0.0.1 FLUI_DB_PORT=${family.defaultPort} PGOPTIONS="${ONLY_ITS_OWN}"`,
        POSTGRES_CREDENTIALS,
        USER_TABLES,
        DATABASES,
        'NAMES=$(databases)',
        'TABLES=0; BYTES=0',
        'while IFS= read -r NAME; do',
        '  [ -n "$NAME" ] || continue',
        '  COUNT=$(user_tables "$NAME")',
        '  [ "$COUNT" -gt 0 ] || continue',
        `  SIZE=$(PGDATABASE="$NAME" ${PSQL} -tA -c "SELECT pg_database_size(current_database())")`,
        '  TABLES=$((TABLES + COUNT)); [ "$SIZE" -le "$BYTES" ] || BYTES=$SIZE',
        'done <<NAMES_END',
        '$NAMES',
        'NAMES_END',
        'echo "$TABLES $BYTES"',
      ].join('\n');

export function dumpScript(family: DumpFamilySpec): string {
  if (family.name !== 'mariadb') {
    return [
      'set -euo pipefail',
      CRYPT_SETUP,
      POSTGRES_CREDENTIALS,
      POSTGRES_ANSWERS,
      family.name === 'ferretdb' ? FERRETDB_DUMP : POSTGRES_DUMP,
      REPORT_SIZE,
    ].join('\n');
  }
  return [
    'set -euo pipefail',
    CRYPT_SETUP,
    MARIADB_CREDENTIALS,
    MARIADB_ANSWERS,
    'DUMP=$(command -v mariadb-dump || command -v mysqldump)',
    `"$DUMP" -h "$FLUI_DB_HOST" -P "$FLUI_DB_PORT" -u "$U" --single-transaction --skip-lock-tables $EXTRA "$DB" | gzip | /flui/rclone rcat "$FLUI_REMOTE" --s3-no-check-bucket`,
    MARIADB_CONTENTS,
    DEFINERS_OF_DATABASE,
    KEEP_RIGHTS,
    `ask_rights() { "$CLIENT" -h "$FLUI_DB_HOST" -P "$FLUI_DB_PORT" -u "$U" -N -B -e "$1" "$DB"; }`,
    'if [ -n "${FLUI_REMOTE_DATABASE-}" ]; then keep_rights /flui/rclone rcat "$FLUI_REMOTE_DATABASE" --s3-no-check-bucket; fi',
    REPORT_SIZE,
  ].join('\n');
}

/** Not `flui-app-id`: every exec into the database finds its pod by that one. */
export const DUMP_OF = 'flui.cloud/dump-of';

export function renderDumpJob(args: {
  jobName: string;
  namespace: string;
  appId: string;
  image: string;
  rcloneImage: string;
  secretName: string;
  script: string;
  env: unknown[];
  envFrom: unknown[];
  imagePullSecrets: unknown[];
  tolerations: unknown[];
  timeoutSeconds: number;
}): Record<string, unknown> {
  const labels = { [DUMP_OF]: args.appId };
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: args.jobName, namespace: args.namespace, labels },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: args.timeoutSeconds,
      ttlSecondsAfterFinished: 600,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: 'Never',
          imagePullSecrets: args.imagePullSecrets,
          tolerations: args.tolerations,
          initContainers: [
            {
              name: 'rclone',
              image: args.rcloneImage,
              command: [
                '/bin/sh',
                '-c',
                `cp "$(command -v rclone)" /flui/rclone && cp /etc/ssl/certs/ca-certificates.crt ${CERTIFICATES}`,
              ],
              volumeMounts: [{ name: 'flui', mountPath: '/flui' }],
            },
          ],
          containers: [
            {
              name: 'dump',
              image: args.image,
              command: ['bash', '-c', args.script],
              env: [
                ...args.env,
                { name: 'RCLONE_CA_CERT', value: CERTIFICATES },
              ],
              envFrom: [
                ...args.envFrom,
                { secretRef: { name: args.secretName } },
              ],
              resources: {
                requests: { cpu: '50m', memory: '64Mi' },
                limits: { memory: '512Mi' },
              },
              volumeMounts: [{ name: 'flui', mountPath: '/flui' }],
            },
          ],
          volumes: [{ name: 'flui', emptyDir: {} }],
        },
      },
    },
  };
}
