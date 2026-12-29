import { cryptSetupScript } from '../utils/rclone-crypt.util';
import { postgresLoad } from './logical-dump-postgres.util';
import {
  DUMP_OF,
  DumpFamilySpec,
  MARIADB_ANSWERS,
  MARIADB_CREDENTIALS,
  POSTGRES_ANSWERS,
  POSTGRES_CREDENTIALS,
} from './logical-dump.util';

/** Only the container with the keys writes here. */
const PIPE = '/pipe';
/** Only the one that loads writes here, and the other reads no more than whether something is there. */
const ENDED = '/ended';

/**
 * A dump holds what the applications of its database put there, and the client
 * that loads it speaks to a server that runs it. So whoever loads has no key of
 * the storage, and whoever has the keys never connects to a database: what is
 * read goes from one container to the other through pipes, and needs no room.
 */
export const BETWEEN = {
  volumes: [
    { name: 'pipe', emptyDir: {} },
    { name: 'ended', emptyDir: {} },
  ],
  loads: [
    { name: 'pipe', mountPath: PIPE, readOnly: true },
    { name: 'ended', mountPath: ENDED },
  ],
  fetches: [
    { name: 'pipe', mountPath: PIPE },
    { name: 'ended', mountPath: ENDED, readOnly: true },
  ],
};

/** The variable with what is read; `start` when whoever reads it may stop before its end. */
export interface Fetch {
  from: 'FLUI_REMOTE' | 'FLUI_REMOTE_DATABASE';
  start?: true;
}

export interface PipeRead {
  pipe: string;
  /** What to run once it was read, before anything of it is believed. */
  whole: string;
  /**
   * What to run when whoever read it failed, before that is believed. The pipe
   * is still open there: one nobody reads any more ends what fills it, which
   * would look like a storage that stopped.
   */
  broke: string;
}

/** The pipe of the one `fetchScript` sends at this place, counted from one. */
export const pipeRead = (n: number): PipeRead => ({
  pipe: `${PIPE}/${n}`,
  whole: `whole ${n}`,
  broke: `broke ${n}`,
});

/**
 * Sends what the storage holds down a pipe for each time it is read, in that
 * order, and says beside it whether it came whole: the end of a pipe looks the
 * same when the storage stopped answering halfway.
 */
export const fetchScript = (fetches: Fetch[]): string =>
  [
    'set -u',
    // However it ends, whoever waits for a pipe is told.
    'ends() {',
    `  for n in ${fetches.map((_, i) => i + 1).join(' ')}; do [ -e "${PIPE}/$n.whole" ] || : > "${PIPE}/$n.cut"; done`,
    `  : > ${PIPE}/there`,
    '}',
    'trap ends EXIT',
    cryptSetupScript(),
    `mkfifo ${fetches.map((_, i) => `${PIPE}/${i + 1}`).join(' ')} || exit 1`,
    `: > ${PIPE}/there`,
    'send() {',
    // Of what is not in a bucket `rclone cat` prints nothing, and ends well.
    '  {',
    '    FOUND=$(rclone lsf "$2") || exit 1',
    '    [ -n "$FOUND" ] || { echo "object not found" >&2; exit 1; }',
    '    exec rclone cat "$2" --buffer-size 8M',
    `  } > "${PIPE}/$1" &`,
    '  SENDS=$!',
    '  while kill -0 "$SENDS" 2> /dev/null; do',
    `    if [ -e ${ENDED}/load ]; then kill -9 "$SENDS" 2> /dev/null; break; fi`,
    '    sleep 1',
    '  done',
    '  wait "$SENDS"',
    '}',
    ...fetches.map(({ from, start }, i) =>
      start
        ? // Whoever stops before its end takes the pipe away, and that is no trouble of the storage.
          `send ${i + 1} "$${from}" 2> /tmp/said || [ $? -gt 128 ] || grep -qi "broken pipe" /tmp/said || { cat /tmp/said >&2; exit 1; }`
        : `send ${i + 1} "$${from}" || exit 1; : > ${PIPE}/${i + 1}.whole`,
    ),
  ].join('\n');

/** To be run by whoever reads the pipes, at its end. */
export const LOAD_ENDS = `: > ${ENDED}/load`;

/** What waits for the pipes, and `whole` and `broke`, which end it with `cut` when one did not come whole. */
export const readingPipes = (cut: string): string =>
  [
    `trap '${LOAD_ENDS}' EXIT`,
    `until [ -e ${PIPE}/there ]; do sleep 1; done`,
    'whole() {',
    `  until [ -e "${PIPE}/$1.whole" ] || [ -e "${PIPE}/$1.cut" ]; do sleep 1; done`,
    `  if [ -e "${PIPE}/$1.cut" ]; then ${cut}; fi`,
    '}',
    'broke() {',
    // As long as whoever sends takes to notice, and to say so.
    '  sleep 3',
    `  if [ -e "${PIPE}/$1.cut" ]; then ${cut}; fi`,
    '}',
  ].join('\n');

/**
 * MariaDB commits as it goes, and half a dump would leave half a database: it
 * is read whole once before a line of it is run.
 */
export const MARIADB_FETCHES: Fetch[] = [
  { from: 'FLUI_REMOTE' },
  { from: 'FLUI_REMOTE' },
];

/**
 * How the client loads a dump: without these it runs the commands of its own it
 * finds there, one of which starts a program, and sends whatever file of its
 * side the server asks for.
 */
export const MARIADB_ONLY_SQL = '--binary-mode --local-infile=0';

/**
 * After the client of MariaDB, which writes the whole statement that failed,
 * rows and all, where whoever collects the logs reads it. What is left is the
 * error, without what it quotes.
 */
export const ONLY_ERRORS = `2>&1 > /dev/null | sed -E -e "/^(ERROR|WARNING)/!d" -e "s/ near '.*//" -e "s/'.*'/'...'/" -e t -e "s/'.*/'.../" >&2`;

/** mariadb-dump 11 opens with a "sandbox mode" command that older clients reject as an unknown one. */
export const NO_SANDBOX_LINE = `sed '1{/enable the sandbox mode/d}'`;

export const loadFetches = (
  family: DumpFamilySpec,
  hasDescription: boolean,
): Fetch[] => {
  if (family.name !== 'postgres') return MARIADB_FETCHES;
  return [
    ...(hasDescription ? [{ from: 'FLUI_REMOTE_DATABASE' as const }] : []),
    { from: 'FLUI_REMOTE' },
  ];
};

/**
 * Loads a dump into a running database, safe to run twice.
 *
 * Postgres: one transaction, and every object of the dump dropped first when
 * it exists. A load that fails leaves the database as it was; a second one —
 * a retried rebuild, or one that loaded and died before recording it — drops
 * what the first put there instead of stopping at the first existing table,
 * or appending the rows a second time. An object the dump does not own that
 * depends on one it drops fails the load, loudly, rather than being cascaded
 * away. MariaDB's dump already drops each table before creating it.
 */
export function loadScript(
  family: DumpFamilySpec,
  hasDescription = false,
): string {
  const [first, second] = [pipeRead(1), pipeRead(2)];
  if (family.name === 'postgres') {
    return [
      'set -euo pipefail',
      readingPipes('echo FLUI_LOAD_UNREAD; exit 1'),
      POSTGRES_CREDENTIALS,
      POSTGRES_ANSWERS,
      postgresLoad(
        hasDescription ? { description: first, dump: second } : { dump: first },
      ),
      'echo FLUI_LOAD_DONE',
    ].join('\n');
  }
  return [
    'set -euo pipefail',
    readingPipes('echo FLUI_LOAD_UNREAD; exit 1'),
    MARIADB_CREDENTIALS,
    MARIADB_ANSWERS,
    'CLIENT=$(command -v mariadb || command -v mysql)',
    String.raw`ENDS=$(gunzip < ${first.pipe} | tail -c 400 | tr -d "\000") || { ${first.whole}; echo FLUI_LOAD_INCOMPLETE; exit 1; }`,
    first.whole,
    'case "$ENDS" in *"-- Dump completed"*) ;; *) echo FLUI_LOAD_INCOMPLETE; exit 1 ;; esac',
    `{ gunzip | ${NO_SANDBOX_LINE} | { "$CLIENT" ${MARIADB_ONLY_SQL} -h "$FLUI_DB_HOST" -P "$FLUI_DB_PORT" -u "$U" "$DB" ${ONLY_ERRORS}; } || { ${second.broke}; exit 1; }; cat > /dev/null; } < ${second.pipe}`,
    second.whole,
    'echo FLUI_LOAD_DONE',
  ].join('\n');
}

/** On a load that leaves its sign: which dump it loaded. */
export const DUMP_REF = 'flui.cloud/dump-ref';
const SIX_HOURS = 6 * 60 * 60;

/** As much as rclone takes to read one file, with room to spare. */
export const FETCH_RESOURCES = {
  requests: { cpu: '25m', memory: '32Mi' },
  limits: { memory: '160Mi' },
};

/** The keys of the storage are in one container and the database is reached from the other. */
export function renderLoadJob(args: {
  jobName: string;
  namespace: string;
  appId: string;
  engineRef?: string;
  image: string;
  rcloneImage: string;
  secretName: string;
  family: DumpFamilySpec;
  hasDescription: boolean;
  host: string;
  port: number;
  env: unknown[];
  envFrom: unknown[];
  imagePullSecrets: unknown[];
  tolerations: unknown[];
  timeoutSeconds: number;
}): Record<string, unknown> {
  const labels = {
    [DUMP_OF]: args.appId,
    ...(args.engineRef ? { [DUMP_REF]: args.engineRef } : {}),
  };
  const { family, hasDescription } = args;
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: args.jobName, namespace: args.namespace, labels },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: args.timeoutSeconds,
      ttlSecondsAfterFinished: args.engineRef ? SIX_HOURS : 600,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          shareProcessNamespace: false,
          imagePullSecrets: args.imagePullSecrets,
          tolerations: args.tolerations,
          containers: [
            {
              name: 'dump',
              image: args.image,
              command: ['bash', '-c', loadScript(family, hasDescription)],
              env: [
                ...args.env,
                { name: 'FLUI_DB_HOST', value: args.host },
                { name: 'FLUI_DB_PORT', value: String(args.port) },
              ],
              envFrom: args.envFrom,
              resources: {
                requests: { cpu: '25m', memory: '32Mi' },
                limits: { memory: '512Mi' },
              },
              volumeMounts: BETWEEN.loads,
            },
            {
              name: 'fetch',
              image: args.rcloneImage,
              command: [
                '/bin/sh',
                '-c',
                fetchScript(loadFetches(family, hasDescription)),
              ],
              envFrom: [{ secretRef: { name: args.secretName } }],
              resources: FETCH_RESOURCES,
              volumeMounts: BETWEEN.fetches,
            },
          ],
          volumes: BETWEEN.volumes,
        },
      },
    },
  };
}
