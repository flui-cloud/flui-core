import { RCLONE_IMAGE } from '../../backups/backups.constants';
import { ONLY_ITS_OWN } from '../../backups/services/logical-dump-description.util';
import {
  DEFINERS_OF_DATABASE,
  DUMPS_ITS_OWN,
  KEEP_RIGHTS,
} from '../../backups/services/logical-dump-mariadb.util';
import {
  CHOOSE_DATABASE,
  DATABASES,
  DESCRIBE_ROLES,
  USER_TABLES,
} from '../../backups/services/logical-dump-postgres.util';
import {
  DumpFamily,
  MARIADB_ANSWERS,
  MARIADB_CONTENTS,
  POSTGRES_ANSWERS,
} from '../../backups/services/logical-dump.util';
import { cryptSetupScript } from '../../backups/utils/rclone-crypt.util';
import { DATA_JOB_LABEL } from '../../infrastructure/egress/egress-policy.core';
import type { CopyInto } from '../data/real/copy-scripts.core';
import {
  KEEP,
  REFUSE,
  SCRATCH,
  WATCH,
} from '../data/restored/restored-scripts.core';
import { jobName } from '../data/step-job.core';
import { FILES } from '../data/step-scripts.core';

const DUMP = `${SCRATCH}/dump`;
/** What recreates the roles of its database, or who its things run as, when it has any. */
const ROLES = `${SCRATCH}/roles`;
const GIB = 1024 ** 3;
const DUMP_SECONDS = 60 * 60;
/** Counts from when the job is made, so it also ends one no server has room for. */
const WHOLE_SECONDS = 90 * 60;
const GOES_AFTER_SECONDS = 24 * 3600;
const NOBODY = 65534;

const ASKS =
  'psql -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=terse';

/** `dump` writes what the database gives, cut one byte past what it may take, and ends as the tool did. */
const bounded = (dump: string): string[] => [
  `( set -o pipefail; ${dump} | head -c "$((FLUI_MOST_BYTES + 1))" > ${DUMP} ) &`,
  'ENDED=0',
  'wait $! || ENDED=$?',
  `if [ "$(wc -c < ${DUMP})" -gt "$FLUI_MOST_BYTES" ]; then refuse big; fi`,
  'if [ "$ENDED" -ne 0 ]; then exit "$ENDED"; fi',
];

const POSTGRES = [
  'export PGPASSWORD="$PASSWORD" PGCONNECT_TIMEOUT=20 PGAPPNAME=flui-last-backup',
  `export PGOPTIONS="${ONLY_ITS_OWN}"`,
  POSTGRES_ANSWERS,
  USER_TABLES,
  DATABASES,
  CHOOSE_DATABASE,
  DESCRIBE_ROLES,
  // Taken without them, it would be of no use to a copy.
  'if [ -n "$KEEP" ] && [ "$(more_roles "$D")" -gt 0 ]; then refuse roles; fi',
  ...bounded(
    'PGDATABASE="$D" pg_dump -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" -U "$U" -Fc $KEEP',
  ),
  `if [ -n "\${DESCRIPTION:-}" ]; then printf '%s\\n' "$DESCRIPTION" > ${ROLES}; fi`,
  'echo "FLUI_DUMP_DATABASE=$D"',
  'echo "FLUI_DUMP_TABLES=$TABLES"',
  `if HELD=$(PGDATABASE="$D" ${ASKS} -tA -c "SELECT pg_database_size(current_database())"); then echo "FLUI_DUMP_HELD=$HELD"; fi`,
  'if [ -n "$LEFT_OUT" ]; then echo "FLUI_DUMP_LEFT_OUT=$LEFT_OUT"; fi',
];

const MARIADB = [
  'export MYSQL_PWD="$PASSWORD"',
  'DUMPS=$(command -v mariadb-dump || command -v mysqldump)',
  MARIADB_ANSWERS,
  'EXTRA="--triggers"',
  'if [ "$U" = root ]; then EXTRA="--routines --triggers --events"; fi',
  'CLIENT=$(command -v mariadb || command -v mysql)',
  `ask_rights() { "$CLIENT" -h "$FLUI_DB_HOST" -P "$FLUI_DB_PORT" -u "$U" -N -B -e "$1" "$D"; }`,
  DEFINERS_OF_DATABASE,
  DUMPS_ITS_OWN,
  KEEP_RIGHTS,
  'may_dump ask_rights',
  ...bounded(
    '"$DUMPS" -h "$FLUI_DB_HOST" -P "$FLUI_DB_PORT" -u "$U" --single-transaction --skip-lock-tables $EXTRA "$D" | gzip',
  ),
  // One that was cut short reads as a dump all the same.
  String.raw`case "$(gunzip < ${DUMP} | tail -c 400 | tr -d "\000")" in *"-- Dump completed"*) ;; *) refuse damaged ;; esac`,
  'DB="$D"',
  MARIADB_CONTENTS,
  `keep_rights tee ${ROLES} > /dev/null`,
];

/** Holds the password of that one database and nothing of the storage: what answers it runs code nobody reviewed. */
export const dumpScript = ({ name }: Pick<DumpFamily, 'name'>): string =>
  [
    'set -euo pipefail',
    REFUSE,
    KEEP,
    ...WATCH,
    'U="$FLUI_DB_USER"',
    'D="$FLUI_DB_NAME"',
    `PASSWORD="$(cat ${FILES}/password)"`,
    ...(name === 'postgres' ? POSTGRES : MARIADB),
  ].join('\n');

/** Holds the keys of the storage, and never speaks to the database. */
export const storeScript = (): string =>
  [
    'set -eu',
    REFUSE,
    cryptSetupScript(),
    `if [ -L ${DUMP} ] || [ ! -f ${DUMP} ]; then refuse damaged; fi`,
    `SIZE=$(wc -c < ${DUMP})`,
    'if [ "$SIZE" -eq 0 ]; then refuse damaged; fi',
    'if [ "$SIZE" -gt "$FLUI_MOST_BYTES" ]; then refuse big; fi',
    `rclone copyto ${DUMP} "$FLUI_REMOTE" --s3-no-check-bucket --buffer-size 8M`,
    String.raw`STORED=$(rclone size --json "$FLUI_REMOTE" | sed -E 's/.*"bytes":([0-9]+).*/\1/')`,
    'if [ "$STORED" != "$SIZE" ]; then refuse stored; fi',
    `if [ -L ${ROLES} ]; then refuse damaged; fi`,
    `if [ -f ${ROLES} ]; then rclone copyto ${ROLES} "$FLUI_REMOTE_DATABASE" --s3-no-check-bucket; fi`,
    'echo "FLUI_COPY_BYTES=$SIZE"',
    'echo FLUI_COPY_DONE=yes',
  ].join('\n');

export interface LastBackupJob {
  run: string;
  namespace: string;
  family: DumpFamily;
  /** The one the original was installed with: that of the instance may be of anybody. */
  image: string;
  from: CopyInto;
  mostBytes: number;
  /** What only the storage needs: its keys are in one container and nowhere else. */
  writer: Record<string, string>;
  imagePullSecrets: unknown[];
  tolerations: unknown[];
}

const gibs = (bytes: number): string => `${Math.ceil(bytes / GIB)}Gi`;

/** Named as a copy, so whatever clears one clears the other. */
export function lastBackupObjects(job: LastBackupJob): {
  secret: Record<string, unknown>;
  job: Record<string, unknown>;
} {
  const { from, namespace, run } = job;
  const name = jobName({ id: run, kind: 'copy' });
  const labels = {
    [DATA_JOB_LABEL]: run,
    'app.kubernetes.io/managed-by': 'flui',
  };
  const metadata = { name, namespace, labels };
  const most = { name: 'FLUI_MOST_BYTES', value: String(job.mostBytes) };
  const home = { name: 'HOME', value: '/tmp' };
  const securityContext = {
    allowPrivilegeEscalation: false,
    capabilities: { drop: ['ALL'] },
  };
  const files = {
    dump: dumpScript(job.family),
    store: storeScript(),
    password: from.password,
  };
  const only = (...keys: string[]) => ({
    secretName: name,
    defaultMode: 0o444,
    items: keys.map((key) => ({ key, path: key })),
  });
  return {
    secret: {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata,
      data: Object.fromEntries(
        Object.entries({ ...files, ...job.writer }).map(([key, value]) => [
          key,
          Buffer.from(value).toString('base64'),
        ]),
      ),
    },
    job: {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata,
      spec: {
        backoffLimit: 0,
        activeDeadlineSeconds: WHOLE_SECONDS,
        ttlSecondsAfterFinished: GOES_AFTER_SECONDS,
        template: {
          metadata: { labels },
          spec: {
            restartPolicy: 'Never',
            activeDeadlineSeconds: DUMP_SECONDS,
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            shareProcessNamespace: false,
            securityContext: {
              runAsNonRoot: true,
              runAsUser: NOBODY,
              runAsGroup: NOBODY,
              fsGroup: NOBODY,
              seccompProfile: { type: 'RuntimeDefault' },
            },
            imagePullSecrets: job.imagePullSecrets,
            tolerations: job.tolerations,
            initContainers: [
              {
                name: 'dump',
                image: job.image,
                command: ['bash', `${FILES}/dump`],
                env: [
                  home,
                  most,
                  { name: 'FLUI_DB_HOST', value: from.host },
                  { name: 'FLUI_DB_PORT', value: String(from.port) },
                  { name: 'FLUI_DB_USER', value: from.user },
                  { name: 'FLUI_DB_NAME', value: from.database },
                ],
                securityContext,
                resources: {
                  requests: {
                    cpu: '50m',
                    memory: '64Mi',
                    'ephemeral-storage': '1Gi',
                  },
                  limits: { memory: '512Mi' },
                },
                volumeMounts: [
                  { name: 'scratch', mountPath: SCRATCH },
                  { name: 'reads', mountPath: FILES, readOnly: true },
                ],
              },
            ],
            containers: [
              {
                name: 'step',
                image: RCLONE_IMAGE,
                command: ['/bin/sh', `${FILES}/store`],
                env: [
                  home,
                  most,
                  ...Object.keys(job.writer).map((key) => ({
                    name: key,
                    valueFrom: { secretKeyRef: { name, key } },
                  })),
                ],
                securityContext,
                resources: {
                  requests: { cpu: '50m', memory: '64Mi' },
                  limits: { memory: '512Mi' },
                },
                volumeMounts: [
                  { name: 'scratch', mountPath: SCRATCH, readOnly: true },
                  { name: 'stores', mountPath: FILES, readOnly: true },
                ],
              },
            ],
            volumes: [
              {
                name: 'scratch',
                emptyDir: { sizeLimit: gibs(job.mostBytes + GIB / 2) },
              },
              { name: 'reads', secret: only('dump', 'password') },
              { name: 'stores', secret: only('store') },
            ],
          },
        },
      },
    },
  };
}

const BIG =
  'What the database holds is more than Flui stores of a temporary instance, so it was stopped before it filled the server.';
const SEVERAL =
  'Its data is in several databases of the same server, and a backup holds one of them.';

/** Why nothing was stored, never with a word of what the database said. `final` when another try would end the same. */
export function whyNotStored(
  dump: string,
  store: string,
  ended: string,
): { reason: string; final?: true } {
  const refused = /^FLUI_COPY_REFUSED=(\S+)/m.exec(`${dump}\n${store}`)?.[1];
  switch (refused) {
    case 'big':
      return { reason: BIG, final: true };
    case 'scratch':
      return {
        reason:
          'The server ran short of room while the database was read, so it was stopped.',
      };
    case 'damaged':
      return { reason: 'The database did not give all of its data.' };
    case 'roles':
      return {
        reason:
          'Others than its user own something in the database, or may do something there, and its user may not read who they are.',
        final: true,
      };
    case 'stored':
      return { reason: 'The storage did not keep all of the backup.' };
  }
  if (/holds no tables and the data is in several others/.test(dump)) {
    return { reason: SEVERAL, final: true };
  }
  if (/no space left on device/i.test(dump)) {
    return { reason: 'There was no room on the server to read the database.' };
  }
  if (/server version mismatch/i.test(dump)) {
    return {
      reason:
        'The database of the instance is newer than the one of the original, whose tools read it.',
      final: true,
    };
  }
  if (/password authentication failed|access denied for user/i.test(dump)) {
    return {
      reason: 'The database refused the password Flui has for it.',
      final: true,
    };
  }
  if (
    /could not (connect|translate)|connection (to server|refused|timed out)|can't connect|unknown (mysql|mariadb)? ?server host/i.test(
      dump,
    )
  ) {
    return { reason: 'The database did not answer.' };
  }
  if (store) {
    return { reason: 'The storage of the backups did not take it.' };
  }
  // What stores it never began, as what reads the database was stopped.
  const why = ended.includes('PodInitializing')
    ? 'It was stopped before all of it was read.'
    : ended;
  return { reason: `The database could not be read. ${why}`.trim() };
}
