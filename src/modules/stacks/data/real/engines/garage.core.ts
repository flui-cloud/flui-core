import { BACKUP_RCLONE_IMAGE } from '../../../../../config/platform-images.config';
import { sizeLabel } from '../real-data.core';
import { STEP_MINUTES } from '../../step-job.core';
import {
  CopyRefused,
  DISK_FULL,
  EngineCopy,
  EngineFacts,
  EngineSource,
  FREE_TO_BEGIN_BYTES,
  ITS_SERVER,
  REFUSE,
  SERVER_FULL,
  counted,
  saidIn,
} from './engine-copy';
import { noteOf } from '../../../core/copy-notes.core';

const FILES = '/flui';
const PORT = 3900;
const REGION = 'garage';
const MIB = 1024 ** 2;
/** What it keeps of each object besides what is in it, and then some. */
const PER_OBJECT_BYTES = 4096;
/** What the job holds of each object of a folder: twice what was measured. */
const LISTED_BYTES = 4096;
const KIB = 1024;

/** Half of what was measured on a busy server of two processors, and it has to fit in what a job may take. */
const OBJECTS_PER_SECOND = 150;
const BYTES_PER_SECOND = 20 * MIB;
const MOST_MINUTES = STEP_MINUTES - 5;

const remote = (name: string, host: string): string[] => [
  `export RCLONE_CONFIG_${name}_TYPE=s3 RCLONE_CONFIG_${name}_PROVIDER=Other RCLONE_CONFIG_${name}_REGION=${REGION} RCLONE_CONFIG_${name}_FORCE_PATH_STYLE=true`,
  `export RCLONE_CONFIG_${name}_ENDPOINT="http://${host}"`,
];

/**
 * An object already there and the same is not brought again, so after an
 * interruption it goes on from where it was. A few at a time: the original
 * serves its own people meanwhile.
 */
const RCLONE = [
  'rclone copy "src:$1" "dst:$1"',
  '--checksum --metadata --transfers 8 --checkers 8 --retries 1 --low-level-retries 3',
  '--contimeout 10s --timeout 60s --buffer-size 0 --multi-thread-streams 0',
  '--max-transfer "${2}B" --cutoff-mode soft --stats 0 --log-level ERROR',
].join(' ');

/**
 * A line for each object: its name as JSON writes it, so that no name is two
 * lines or two fields, then its size, its hash and when it was written.
 */
const LISTED = String.raw`awk '
  index($0, "{\"Path\":\"") == 1 {
    at = index($0, "\",\"Name\":"); name = substr($0, 10, at - 10); rest = substr($0, at)
    match(rest, /"Size":[0-9]+/); size = substr(rest, RSTART + 7, RLENGTH - 7)
    match(rest, /"ModTime":"[^"]*/); time = substr(rest, RSTART + 11, RLENGTH - 11)
    hash = match(rest, /"md5":"[^"]*/) ? substr(rest, RSTART + 7, RLENGTH - 7) : ""
    print name "\t" size "\t" hash "\t" time
  }'`;

/**
 * What of the original is not in the copy as it is: how many, how big, and how
 * many of them no tool can ask for by their name. Only what was there when the
 * job began counts: what changes meanwhile may be there or not.
 */
const MISSING = String.raw`awk -F '\t' -v SINCE="$SINCE" -v OVERHEAD=${PER_OBJECT_BYTES} '
  FILENAME == ARGV[1] { size[$1] = $2; hash[$1] = $3; next }
  ($1 in size) && size[$1] == $2 && (hash[$1] == $3 || hash[$1] == "" || $3 == "") { next }
  $4 >= SINCE { next }
  { left++; bytes += $2 + OVERHEAD }
  ("/" $1 "/") ~ /\/(．|．．)\// { odd++ }
  END { printf "%.0f %.0f %.0f", left, bytes, odd }' /tmp/to /tmp/from`;

/** Its errors name what is in the data, so they stay in the job. */
const COPY = [
  'set -u',
  REFUSE,
  ...ITS_SERVER,
  ...remote('SRC', '$FLUI_DB_HOST:$FLUI_DB_PORT'),
  ...remote('DST', '$FLUI_TO_HOST:$FLUI_TO_PORT'),
  'export RCLONE_CONFIG_SRC_ACCESS_KEY_ID="$GARAGE_DEFAULT_ACCESS_KEY" RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY="$GARAGE_DEFAULT_SECRET_KEY"',
  `export RCLONE_CONFIG_DST_ACCESS_KEY_ID="$(cat ${FILES}/to.key)" RCLONE_CONFIG_DST_SECRET_ACCESS_KEY="$(cat ${FILES}/to.secret)"`,
  'export RCLONE_CONFIG=/dev/null TZ=UTC',
  `if [ "$(free)" -lt ${FREE_TO_BEGIN_BYTES} ]; then refuse server; fi`,
  'if [ "$(disk /tmp)" -lt "$FLUI_DISK_BYTES" ]; then refuse disk; fi',
  'REACHED=""',
  'for _ in $(seq 1 30); do if nc -z -w 2 "$FLUI_TO_HOST" "$FLUI_TO_PORT"; then REACHED=yes; break; fi; sleep 2; done',
  'if [ -z "$REACHED" ]; then refuse unreachable; fi',
  'answers() { nc -z -w 2 "$FLUI_DB_HOST" "$FLUI_DB_PORT" && nc -z -w 2 "$FLUI_TO_HOST" "$FLUI_TO_PORT"; }',
  `copy() { exec ${RCLONE}; }`,
  // One that stops takes nobody new, and waits ten seconds for who is still connected.
  'give_way() {',
  '  SILENT=0',
  '  while sleep 1; do',
  '    if short; then echo FLUI_COPY_GAVE_WAY=server; touch /tmp/gave; kill "$1" 2> /dev/null; return; fi',
  '    if nc -z -w 2 "$FLUI_DB_HOST" "$FLUI_DB_PORT"; then SILENT=0; continue; fi',
  '    SILENT=$((SILENT + 1))',
  '    if [ "$SILENT" -ge 2 ]; then kill "$1" 2> /dev/null; return; fi',
  '  done',
  '}',
  'list() {',
  '  rclone lsjson -R --files-only --hash --hash-type md5 --no-mimetype --use-server-modtime --retries 1 "$1" > /tmp/list 2> /tmp/said || return $?',
  `  ${LISTED} /tmp/list > "$2"`,
  '}',
  `held() { awk -F '\t' '{ n++; bytes += $2 } END { printf "%.0f %.0f", n, bytes }' /tmp/to; }`,
  `missing() { ${MISSING}; }`,
  'all() {',
  '  OBJECTS=0; BYTES=0',
  '  for BUCKET in $FLUI_BUCKETS; do',
  '    list "src:$BUCKET" /tmp/from || { if [ $? = 3 ]; then refuse "bucket $BUCKET"; fi; return 1; }',
  '    rclone mkdir "dst:$BUCKET" 2> /tmp/said || return 1',
  '    list "dst:$BUCKET" /tmp/to || return 1',
  '    set -- $(held) $(missing)',
  // What is there already takes room too, whichever attempt brought it.
  `    ROOM=$((FLUI_MOST_BYTES - BYTES - $2 - (OBJECTS + $1) * ${PER_OBJECT_BYTES}))`,
  '    if [ "$4" -gt "$ROOM" ]; then refuse room; fi',
  '    copy "$BUCKET" "$ROOM" 2> /tmp/said &',
  '    READER=$!',
  '    give_way "$READER" &',
  '    WATCH=$!',
  '    wait "$READER"',
  '    CODE=$?',
  '    kill "$WATCH" 2> /dev/null',
  '    if [ -e /tmp/gave ]; then exit 5; fi',
  '    if [ "$CODE" = 8 ]; then refuse room; fi',
  // What it says of itself is not what counts: one that was deleted under it is an error to it.
  '    list "dst:$BUCKET" /tmp/to || return 1',
  '    set -- $(held) $(missing)',
  '    if [ "$3" != 0 ]; then list "src:$BUCKET" /tmp/from || return 1; set -- $(held) $(missing); fi',
  '    if [ "$5" != 0 ]; then refuse "names $5"; fi',
  '    if [ "$3" != 0 ]; then LEFT="$3"; return 1; fi',
  '    OBJECTS=$((OBJECTS + $1)); BYTES=$((BYTES + $2))',
  '  done',
  '}',
  // Said in whole seconds: what was written right before must not pass for later.
  'sleep 1',
  'SINCE=$(date -u +%Y-%m-%dT%H:%M:%S)',
  'for TRY in 1 2 3 4 5 6; do',
  '  LEFT=""',
  '  if all; then',
  '    echo "FLUI_COPY_OBJECTS=$OBJECTS"',
  '    echo "FLUI_COPY_BYTES=$BYTES"',
  '    echo "FLUI_COPY_LEFT=$FLUI_LEFT"',
  '    echo FLUI_COPY_DONE=yes',
  '    exit 0',
  '  fi',
  '  echo "FLUI_COPY_AGAIN=$TRY"',
  '  if [ "$TRY" != 6 ]; then if answers; then sleep 5; else sleep 15; fi; fi',
  'done',
  'if grep -qiE "AccessDenied|Forbidden|InvalidAccessKey|SignatureDoesNotMatch" /tmp/said; then refuse denied; fi',
  'if grep -qiE "no space|disk full|StorageFull|QuotaExceeded" /tmp/said; then refuse room; fi',
  'if [ -n "$LEFT" ] && answers; then refuse "incomplete $LEFT"; fi',
  'echo FLUI_COPY_CUT=yes',
  'exit 5',
].join('\n');

interface Bucket {
  id: string;
  globalAliases: string[];
  bytes: number;
  objects: number;
  keys: Array<{
    accessKeyId: string;
    bucketLocalAliases: string[];
    permissions: { read?: boolean };
  }>;
}

/** Its own tool, which only asks. */
async function admin<T>(
  { ask }: EngineSource,
  endpoint: string,
  payload?: object,
): Promise<T> {
  const said = await ask([
    '/garage',
    'json-api',
    endpoint,
    ...(payload ? [JSON.stringify(payload)] : []),
  ]);
  return JSON.parse(said) as T;
}

const NAME = /^[a-z0-9][a-z0-9._-]*$/i;

async function look(source: EngineSource): Promise<EngineFacts> {
  const key = source.env.get('GARAGE_DEFAULT_ACCESS_KEY');
  if (!key || !source.env.get('GARAGE_DEFAULT_SECRET_KEY')) {
    throw new CopyRefused(
      'Flui does not know an access key of it, so it cannot read what is in it.',
    );
  }
  const found = await admin<Array<{ id: string }>>(source, 'ListBuckets');
  const taken: Array<Bucket & { name: string }> = [];
  const left: string[] = [];
  for (const { id } of found) {
    const bucket = await admin<Bucket>(source, 'GetBucketInfo', { id });
    const own = bucket.keys.find((k) => k.accessKeyId === key);
    const name = bucket.globalAliases[0] ?? own?.bucketLocalAliases[0];
    if (own?.permissions.read && name && NAME.test(name)) {
      taken.push({ ...bucket, name });
    } else {
      const others = bucket.keys.flatMap((k) => k.bucketLocalAliases);
      left.push(name ?? others[0] ?? id.slice(0, 12));
    }
  }
  if (left.length && !taken.length) {
    throw new CopyRefused(
      `The access key Flui knows can read none of its buckets: ${left.join(', ')}. Let it read them, or leave it empty.`,
    );
  }
  const sum = (of: 'bytes' | 'objects') =>
    taken.reduce((total, b) => total + b[of], 0);
  const objects = sum('objects');
  const minutes = Math.ceil(
    (objects / OBJECTS_PER_SECOND + sum('bytes') / BYTES_PER_SECOND) / 60,
  );
  if (minutes > MOST_MINUTES) {
    throw new CopyRefused(
      `It has ${counted(objects, 'object')}, ${sizeLabel(sum('bytes'))}. Copying them may take ${minutes} minutes, and a copy has to end within ${STEP_MINUTES}. Leave it empty, or remove what is no longer needed first.`,
    );
  }
  const names = taken.map((b) => b.name);
  return {
    database: names.join(', '),
    own: false,
    tables: 0,
    bytes: sum('bytes') + objects * PER_OBJECT_BYTES,
    major: null,
    leftOut: [],
    noted: [
      noteOf(
        'not_one_moment',
        `it has ${counted(objects, 'object')} in ${counted(names.length, 'bucket')}${names.length ? ` (${names.join(', ')})` : ''}, read one after the other while the original runs. What is added, changed or deleted meanwhile may be in the copy or not, and may not match what a database says of it.`,
      ),
      noteOf(
        'left_out',
        'the copy has an access key of its own. The other access keys of the original, the rules, limits, websites and further names of its buckets, and empty folders are not copied.',
      ),
      ...(left.length
        ? [
            noteOf(
              'left_out',
              `these buckets are not copied, because the access key Flui knows cannot read them: ${left.join(', ')}.`,
            ),
          ]
        : []),
    ],
    tells: { FLUI_BUCKETS: names.join(' '), FLUI_LEFT: left.join(', ') },
    memory: {
      requests: 128 * MIB + (objects * LISTED_BYTES) / 2,
      limits: 384 * MIB + objects * LISTED_BYTES,
    },
    disk: {
      requests: 32 * MIB + objects * KIB,
      limits: 64 * MIB + 2 * objects * KIB,
    },
  };
}

function whyNot(log: string): string | null {
  if (saidIn(log, 'GAVE_WAY')) return SERVER_FULL;
  const refused = saidIn(log, 'REFUSED');
  const [why, first] = refused?.split(' ') ?? [null];
  switch (why) {
    case null:
      return saidIn(log, 'CUT')
        ? 'The original, or the copy, stopped answering while the data was copied, and did not come back in time.'
        : null;
    case 'room':
      return 'The copy has no room for it. Give the original a bigger volume, then ask again.';
    case 'server':
      return SERVER_FULL;
    case 'disk':
      return DISK_FULL;
    case 'bucket':
      return `The bucket "${first}" is not in the original any more. Ask again without it.`;
    case 'names':
      return `${counted(Number(first), 'object')} of the original cannot be copied: a part of the name is only "." or "..", which no tool can ask for. Rename or remove them, or leave it empty.`;
    case 'incomplete':
      return `${counted(Number(first), 'object')} of the original did not arrive, however many times it was tried. Ask again, or leave it empty.`;
    case 'denied':
      return 'The original no longer accepts the access key Flui knows.';
    default:
      return 'The copy did not answer.';
  }
}

/** Object by object with the key of each side, because the image has neither a shell nor a way to copy itself. */
export const GARAGE_COPY: EngineCopy = {
  defaultPort: PORT,
  image: BACKUP_RCLONE_IMAGE,
  look,
  signIn: (env) => {
    const [key, secret] = [
      'GARAGE_DEFAULT_ACCESS_KEY',
      'GARAGE_DEFAULT_SECRET_KEY',
    ].map((name) => env.get(name));
    return key && secret ? { 'to.key': key, 'to.secret': secret } : null;
  },
  files: { main: COPY },
  whyNot,
  howMuch: (log) => {
    const objects = saidIn(log, 'OBJECTS');
    const left = saidIn(log, 'LEFT');
    if (!objects) return '';
    return [
      `${counted(Number(objects), 'object')}, ${sizeLabel(Number(saidIn(log, 'BYTES') ?? 0))}.`,
      left &&
        `These buckets were not copied, because the access key Flui knows cannot read them: ${left}.`,
    ]
      .filter(Boolean)
      .join(' ');
  },
};
