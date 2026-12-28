import { sizeLabel } from '../real-data.core';
import {
  CopyRefused,
  DISK_FULL,
  EngineCopy,
  EngineFacts,
  EngineNeighbours,
  EngineSource,
  FREE_TO_BEGIN_BYTES,
  ITS_SERVER,
  ITS_SERVER_FULL,
  LEAST_FREE_BYTES,
  REFUSE,
  SERVER_FULL,
  counted,
  saidIn,
} from './engine-copy';
import { noteOf } from '../../../core/copy-notes.core';

const FILES = '/flui';
const PORT = 6379;
const MIB = 1024 ** 2;
/** What a save needs besides the data: the process that writes it, and its buffers. */
const SPARE_BYTES = 16 * MIB;

/** Its variables may name a password nobody asks for: then it is not needed, and is not refused either. */
const PASSWORDS = ['REDIS_PASSWORD', 'VALKEY_PASSWORD', 'REDISCLI_AUTH'];

const ASK = [
  `P="\${REDIS_PASSWORD:-\${VALKEY_PASSWORD:-\${REDISCLI_AUTH:-}}}"`,
  'unset REDISCLI_AUTH',
  'as() ( if [ -n "$1" ]; then export REDISCLI_AUTH="$1"; fi; shift; exec "$@" )',
  'from() { as "$P" timeout 5 redis-cli -e -h "$FLUI_DB_HOST" -p "$FLUI_DB_PORT" "$@"; }',
  String.raw`has() { printf '%s\n' "$I" | tr -d '\r' | sed -n "s/^$1://p" | head -n 1; }`,
];

/**
 * A snapshot is written by a second process that shares the memory of the
 * first, and every page that changes meanwhile is kept twice. At worst that is
 * all of it, and then the original must still have room.
 */
const LOOK = [
  'I=$(from INFO)',
  'if [ "$(has cluster_enabled)" = 1 ]; then refuse cluster; fi',
  'if [ "$(has loading)" = 1 ]; then refuse loading; fi',
  // Those that came with the server are not files.
  `MODULES=$(from MODULE LIST | awk 'last == "path" && /[.\\/]/ { found = 1 } { last = $0 } END { print found }')`,
  'if [ -n "$MODULES" ]; then refuse modules; fi',
  // Otherwise the snapshot would be written on the volume of the original.
  'if [ "$(from CONFIG GET repl-diskless-sync | tail -n 1)" != yes ]; then refuse disk; fi',
  'NAME=$(has server_name); NAME=${NAME:-redis}',
  'VERSION=$(has valkey_version); VERSION=${VERSION:-$(has redis_version)}',
  'USED=$(has used_memory)',
  'RSS=$(has used_memory_rss)',
  `if [ "\${FLUI_LIMIT_BYTES:-0}" -gt 0 ] && [ $((RSS * 2 + ${SPARE_BYTES})) -gt "$FLUI_LIMIT_BYTES" ]; then refuse "memory $RSS $FLUI_LIMIT_BYTES"; fi`,
];

/**
 * How many times what the original holds may be wanted again on the server the
 * script runs on: once for what changes in the original while it is read, once
 * for the job, and twice for the copy, which saves what it received.
 */
const serverHolds = (times: string): string =>
  `NEED=$((RSS * (${times}) + ${FREE_TO_BEGIN_BYTES})); FREE=$(free); if [ "$NEED" -gt "$FREE" ]; then refuse "server $NEED $FREE"; fi`;

const COUNT_KEYS = String.raw`printf '%s\n' "$I" | awk -F '[=,]' '/^db[0-9]+:keys=/ { n += $2 } END { printf "%.0f", n }'`;

const LOOK_SCRIPT = [
  'set -euo pipefail',
  REFUSE,
  ...ITS_SERVER.slice(1),
  'for TOOL in redis-cli redis-server timeout awk nc truncate; do command -v $TOOL > /dev/null || refuse tools; done',
  'FLUI_LIMIT_BYTES=$(cat /sys/fs/cgroup/memory.max 2> /dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2> /dev/null || echo max)',
  // Without a limit the older kernels say a number no server has.
  'case "$FLUI_LIMIT_BYTES" in max | ????????????????*) FLUI_LIMIT_BYTES=0 ;; esac',
  ...ASK,
  ...LOOK,
  serverHolds('1 + FLUI_NEIGHBOURS'),
  `KEYS=$(${COUNT_KEYS})`,
  'echo "FLUI_COPY_NAME=$NAME"',
  'echo "FLUI_COPY_VERSION=$VERSION"',
  'echo "FLUI_COPY_BYTES=$USED"',
  'echo "FLUI_COPY_KEYS=$KEYS"',
  'echo "FLUI_COPY_RSS=$RSS"',
  'echo "FLUI_COPY_LIMIT=$FLUI_LIMIT_BYTES"',
  'echo "FLUI_COPY_FREE=$FREE"',
  'echo "FLUI_COPY_FORK=$(has latest_fork_usec)"',
].join('\n');

/**
 * One round of keys from the snapshot into the copy. A script of the server
 * itself, so that a key is whatever bytes it is and never passes a shell.
 */
const SEND = `local at = redis.call('SCAN', ARGV[4], 'COUNT', 500)
local keys, bytes, most = {}, 0, 0
local function send()
  if #keys == 0 then return end
  local call = {'MIGRATE', ARGV[1], ARGV[2], '', ARGV[3], 60000, 'COPY', 'REPLACE'}
  if ARGV[6] and ARGV[6] ~= '' then
    call[#call + 1] = 'AUTH'
    call[#call + 1] = ARGV[6]
  end
  call[#call + 1] = 'KEYS'
  for _, key in ipairs(keys) do call[#call + 1] = key end
  local sent = redis.pcall(unpack(call))
  if type(sent) == 'table' and sent.err then
    if most * 2 > tonumber(ARGV[5]) and not sent.err:find('OOM') then
      return redis.error_reply('FLUI too big')
    end
    return sent
  end
  keys, bytes, most = {}, 0, 0
end
for _, key in ipairs(at[2]) do
  keys[#keys + 1] = key
  local size = redis.call('MEMORY', 'USAGE', key) or 0
  bytes, most = bytes + size, math.max(most, size)
  if bytes > ${4 * MIB} then
    local failed = send()
    if failed then return failed end
  end
end
return send() or at[1]
`;

/**
 * While it is read, the original waits for this reader before it stops, and
 * its memory may grow. In both cases the reader goes, and the original is as
 * free as before within the second. Until the end, what the job and the copy
 * take is taken from the server, and the job goes before anybody else has to.
 */
const GIVE_WAY = [
  'give_way() {',
  '  SILENT=0',
  '  while sleep 1; do',
  '    WHY=""',
  '    if short; then WHY=server; fi',
  '    if [ -z "$WHY" ] && kill -0 "$1" 2> /dev/null; then',
  // One that stops is no longer reached by its name, and waits for the reader all the same.
  '      if ! I=$(from INFO 2> /dev/null); then',
  '        SILENT=$((SILENT + 1))',
  '        if [ "$SILENT" -lt 2 ]; then continue; fi',
  '        kill "$1" 2> /dev/null',
  '        return',
  '      fi',
  '      SILENT=0',
  '      if [ -n "$(has shutdown_in_milliseconds)" ]; then WHY=stopping; fi',
  `      if [ "$FLUI_LIMIT_BYTES" -gt 0 ] && [ $(($(has used_memory_rss) + $(has current_cow_size) + ${SPARE_BYTES})) -gt "$FLUI_LIMIT_BYTES" ]; then WHY=memory; fi`,
  `      if [ "$ORIGINAL_MAY" -gt 0 ] && [ $(($(has used_memory_rss) + $(has current_cow_size) + ${LEAST_FREE_BYTES})) -gt "$ORIGINAL_MAY" ]; then WHY=home; fi`,
  '    fi',
  '    if [ -n "$WHY" ]; then',
  '      echo "FLUI_COPY_GAVE_WAY=$WHY"',
  '      touch "$D/gave"',
  '      kill "$1" $(cat "$D/server" 2> /dev/null) 2> /dev/null',
  '      return',
  '    fi',
  '  done',
  '}',
].join('\n');

/**
 * As a replica that wants the data once and none of what follows, so nothing
 * is kept for it there. `redis-cli --rdb` asks the same, but does not say its
 * version, and Valkey then fails on what older ones did not have.
 */
const READ_SNAPSHOT = [
  'set -eu',
  // Each waits for its answer: the server takes a SYNC only when it has none left to give.
  'say() { printf "$@"; IFS= read -r LINE; }',
  String.raw`if [ -n "$P" ]; then say '*2\r\n$4\r\nAUTH\r\n$%s\r\n%s\r\n' "$(printf %s "$P" | wc -c)" "$P"; fi`,
  String.raw`if [ "$NAME" = valkey ]; then say 'REPLCONF version %s\r\n' "$VERSION"; fi`,
  String.raw`say 'REPLCONF capa eof\r\n'`,
  String.raw`say 'REPLCONF rdb-only 1\r\n'`,
  String.raw`printf 'SYNC\r\n'`,
  'END=""',
  `while [ -z "$END" ]; do IFS= read -r LINE; case "$LINE" in '$EOF:'*) END=$(printf %s "$LINE" | cut -c 6-45) ;; -*) exit 1 ;; esac; done`,
  'cat > "$D/copy.rdb"',
  // It ends with the mark it was announced with, or it is not whole. Redis does not load it with the mark.
  '[ "$(tail -c 40 "$D/copy.rdb")" = "$END" ]',
  'truncate -s $(($(wc -c < "$D/copy.rdb") - 40)) "$D/copy.rdb"',
].join('\n');

/**
 * Of each database: the keys that stay as long as nobody touches them, and
 * those that end by themselves. A key some fields of which end is in neither.
 */
const COUNTED = String.raw`counted() {
  printf '%s\n' "$I" | tr -d '\r' | awk '/^db[0-9]+:keys=/ {
    split($0, at, ":"); n = split(at[2], said, ","); keys = 0; ends = 0; parts = 0
    for (i = 1; i <= n; i++) {
      split(said[i], v, "=")
      if (v[1] == "keys") keys = v[2]
      if (v[1] == "expires") ends = v[2]
      if (v[1] == "subexpiry" || v[1] == "keys_with_volatile_items") parts = v[2]
    }
    print at[1], keys - ends - parts, ends
  }'
}`;

/** How many keys of the snapshot are not in the copy. */
const MISSING = String.raw`awk '
  FILENAME == ARGV[1] { stay[$1] = $2; ends[$1] = $3; next }
  { stay[$1] -= $2; ends[$1] -= $3 }
  END {
    for (db in stay) lost += (stay[db] > 0 ? stay[db] : 0) + (ends[db] > 0 ? ends[db] : 0)
    printf "%.0f", lost
  }' "$D/had" "$D/has"`;

/**
 * The snapshot is taken whole by the job, which is the quickest the original
 * can be left alone, and goes into the copy from there. The original is never
 * told of the copy, nor the copy of the original.
 */
const COPY = [
  'set -euo pipefail',
  REFUSE,
  ...ITS_SERVER,
  ...ASK,
  `to() { as "$(cat ${FILES}/to.password)" timeout 60 redis-cli -e -h "$FLUI_TO_HOST" -p "$FLUI_TO_PORT" "$@"; }`,
  'lost() { echo FLUI_COPY_CUT=yes; exit 5; }',
  'D=$(mktemp -d)',
  'here() { redis-cli -e -s "$D/socket" "$@"; }',
  'if ! REFUSED=$(from PING 2>&1) || [ "$REFUSED" = "" ]; then refuse source; fi',
  ...LOOK,
  // This may be another server than that of the original, and that of the copy a third one.
  'TIMES=1',
  'if [ "$FLUI_ON" = "$FLUI_FROM_ON" ]; then TIMES=$((TIMES + 1)); fi',
  'if [ "$FLUI_ON" = "$FLUI_TO_ON" ]; then TIMES=$((TIMES + 2)); fi',
  serverHolds('TIMES'),
  // The job cannot see the memory of another server: it goes by what was free there when Flui asked.
  'ORIGINAL_MAY=0',
  'if [ "$FLUI_ON" != "$FLUI_FROM_ON" ]; then',
  // The copy may be there, and takes twice as much.
  '  BESIDE=0; if [ "$FLUI_TO_ON" = "$FLUI_FROM_ON" ]; then BESIDE=$((RSS * 2)); fi',
  '  ORIGINAL_MAY=$((FLUI_FROM_FREE + FLUI_FROM_RSS - BESIDE))',
  `  NEED=$((RSS * 2 - FLUI_FROM_RSS + BESIDE + ${FREE_TO_BEGIN_BYTES}))`,
  '  if [ "$NEED" -gt "$FLUI_FROM_FREE" ]; then refuse "server $NEED $FLUI_FROM_FREE"; fi',
  'fi',
  'if [ "$(disk "$D")" -lt "$FLUI_DISK_BYTES" ]; then refuse space; fi',
  'REACHED=""',
  'for _ in $(seq 1 30); do if to PING > /dev/null 2>&1; then REACHED=yes; break; fi; sleep 2; done',
  'if [ -z "$REACHED" ]; then refuse unreachable; fi',
  'if [ "$USED" -gt "$FLUI_MOST_BYTES" ]; then refuse room; fi',
  'DATABASES=$(from CONFIG GET databases | tail -n 1)',
  'BIGGEST=$(to CONFIG GET proto-max-bulk-len | tail -n 1)',
  'I=$(to INFO server)',
  // One that started again since may have lost what it had not saved.
  'RUN=$(has run_id)',
  'TO_NAME=$(has server_name); TO_NAME=${TO_NAME:-redis}',
  'TO_VERSION=$(has valkey_version); TO_VERSION=${TO_VERSION:-$(has redis_version)}',
  'if [ "$TO_NAME" != "$NAME" ]; then refuse "engine $NAME $TO_NAME"; fi',
  `if awk -v TO="$TO_VERSION" -v OF="$VERSION" 'BEGIN { split(TO, t, "."); split(OF, o, "."); exit !(t[1] + 0 < o[1] + 0 || (t[1] == o[1] && t[2] + 0 < o[2] + 0)) }'; then refuse "version $VERSION $TO_VERSION"; fi`,
  GIVE_WAY,
  'SERVER=""; WATCH=""',
  `trap 'kill $SERVER $WATCH 2> /dev/null || true; rm -rf "$D"' EXIT`,
  'export P NAME VERSION D',
  `timeout 600 nc "$FLUI_DB_HOST" "$FLUI_DB_PORT" -e /bin/sh ${FILES}/read &`,
  'READER=$!',
  'give_way "$READER" &',
  'WATCH=$!',
  'if ! wait "$READER"; then lost; fi',
  'if [ "$(wc -c < "$D/copy.rdb")" -gt "$FLUI_MOST_BYTES" ]; then refuse room; fi',
  'redis-server --port 0 --unixsocket "$D/socket" --save "" --appendonly no --dir "$D" --dbfilename copy.rdb --databases "$DATABASES" > "$D/said" 2>&1 &',
  'SERVER=$!',
  'echo "$SERVER" > "$D/server"',
  'until here PING 2> /dev/null | grep -q PONG; do kill -0 "$SERVER" 2> /dev/null || refuse unreadable; sleep 1; done',
  'rm -f "$D/copy.rdb"',
  COUNTED,
  'I=$(here INFO keyspace)',
  'counted > "$D/had"',
  String.raw`for DB in $(sed 's/^db\([0-9]*\) .*/\1/' "$D/had"); do`,
  '  AT=0',
  '  while :; do',
  `    AT=$(here -n "$DB" -x EVAL "$(cat ${FILES}/send.lua)" 0 "$FLUI_TO_HOST" "$FLUI_TO_PORT" "$DB" "$AT" "$BIGGEST" < ${FILES}/to.password 2> "$D/said") || {`,
  '      if grep -q "FLUI too big" "$D/said"; then refuse "key $BIGGEST"; fi',
  '      if grep -qE "MISCONF|OOM" "$D/said"; then refuse full; fi',
  '      lost',
  '    }',
  '    if [ "$AT" = 0 ]; then break; fi',
  '  done',
  'done',
  'if [ -n "$(here FUNCTION LIST)" ]; then',
  '  here FUNCTION DUMP | head -c -1 | to -X PAYLOAD FUNCTION RESTORE PAYLOAD REPLACE > /dev/null',
  'fi',
  // Both sides end keys by themselves, one a moment before the other, so it is asked until they agree.
  'for _ in $(seq 1 30); do',
  '  I=$(to INFO) || lost',
  '  if [ "$(has run_id)" != "$RUN" ]; then lost; fi',
  '  if [ "$(has evicted_keys)" != 0 ]; then refuse "evicted $(has evicted_keys)"; fi',
  '  counted > "$D/has"',
  '  I=$(here INFO keyspace) || lost',
  '  counted > "$D/had"',
  `  MISSING=$(${MISSING})`,
  '  if [ "$MISSING" = 0 ]; then break; fi',
  '  sleep 1',
  'done',
  'if [ "$MISSING" != 0 ]; then refuse "incomplete $MISSING"; fi',
  // The copy needs the room now, to save what it received.
  'kill "$SERVER" 2> /dev/null || true; wait "$SERVER" 2> /dev/null || true',
  // On its volume before anybody counts on it.
  'for _ in 1 2 3; do',
  '  to BGSAVE > /dev/null 2>&1 || true',
  '  while :; do',
  '    if [ -e "$D/gave" ]; then lost; fi',
  '    I=$(to INFO) || lost',
  '    if [ "$(has run_id)" != "$RUN" ]; then lost; fi',
  '    if [ "$(has rdb_bgsave_in_progress)" = 0 ]; then break; fi',
  '    sleep 1',
  '  done',
  '  if [ "$(has rdb_last_bgsave_status)" = ok ] && [ "$(has rdb_changes_since_last_save)" = 0 ]; then',
  '    echo "FLUI_COPY_BYTES=$USED"',
  `    echo "FLUI_COPY_KEYS=$(${COUNT_KEYS})"`,
  '    echo FLUI_COPY_DONE=yes',
  '    exit 0',
  '  fi',
  '  sleep 2',
  'done',
  'refuse full',
].join('\n');

const NO_ROOM =
  'The copy has no room for it. Give the original a bigger volume, then ask again.';

const size = (bytes: string): string => sizeLabel(Number(bytes));
const needed = (rss: string): string =>
  sizeLabel(Number(rss) * 2 + SPARE_BYTES);

function whyRefused(log: string): string | null {
  const refused = saidIn(log, 'REFUSED');
  if (!refused) return null;
  const [why, first, second] = refused.split(' ');
  switch (why) {
    case 'memory':
      return `It holds ${size(first)} in memory and may have ${size(second)}. While it is copied it may need as much again for what changes meanwhile, so it could be stopped for lack of memory. Give it at least ${needed(first)}, then ask again.`;
    case 'server':
      return `Copying it may take ${size(first)} of memory from its server, for what changes in it meanwhile, for the job and for the copy, and only ${size(second)} is left there. Free some memory, or add a server, then ask again.`;
    case 'space':
      return DISK_FULL;
    case 'cluster':
      return 'It is one part of a cluster, and Flui copies only one that holds all of its data.';
    case 'loading':
      return 'It is still reading its data from its volume. Ask again when it has started.';
    case 'modules':
      return 'It runs with modules, whose data Flui cannot bring into the copy.';
    case 'disk':
      return 'It is set to write a file on its own volume whenever it is read whole, and Flui writes nothing in the original. Turn `repl-diskless-sync` back on first.';
    case 'tools':
      return 'Its image has not the tools the copy needs.';
    case 'engine':
      return `The original is ${first} and the copy ${second}, and the data of one is not for the other.`;
    case 'version':
      return `The original runs version ${first} and the copy version ${second}, which is older and cannot take its data. Ask for a new copy.`;
    case 'room':
      return NO_ROOM;
    case 'full':
      return 'The copy could not take all of it: it ran out of memory, or of room on its volume. Give the original more of them, then ask again.';
    case 'key':
      return `One of its keys is too big to be sent: a server takes ${size(first)} in one piece at most. Split or remove it, or leave it empty.`;
    case 'evicted':
      return `The copy ran out of memory and dropped ${counted(Number(first), 'key')}, as it is set to. Give the original more memory, or leave it empty.`;
    case 'incomplete':
      return `${counted(Number(first), 'key')} of the original did not arrive. Ask again, or leave it empty.`;
    case 'unreadable':
      return 'What the original sent could not be read back.';
    case 'source':
      return 'The original did not answer, or did not accept the password Flui knows.';
    default:
      return 'The copy did not answer.';
  }
}

function whyNot(log: string): string | null {
  // First: what it did next may have failed because of it.
  switch (saidIn(log, 'GAVE_WAY')) {
    case 'stopping':
      return 'The original was being stopped or updated, and would have waited for the copy, so the copy gave way. Ask again when it runs.';
    case 'memory':
      return 'The original was running out of memory while it was read, so the copy gave way. Give it more memory, then ask again.';
    case 'server':
      return SERVER_FULL;
    case 'home':
      return ITS_SERVER_FULL;
    default:
      return (
        whyRefused(log) ??
        (saidIn(log, 'CUT')
          ? 'The original, or the copy, stopped answering while the data was copied.'
          : null)
      );
  }
}

async function look(
  { ask, port }: EngineSource,
  near?: EngineNeighbours,
): Promise<EngineFacts> {
  const neighbours = (near?.job ? 1 : 0) + (near?.copy ? 2 : 0);
  const script = Buffer.from(
    `export FLUI_DB_HOST=127.0.0.1 FLUI_DB_PORT=${port} FLUI_NEIGHBOURS=${neighbours}\n${LOOK_SCRIPT}`,
  ).toString('base64');
  const said = await ask([
    'sh',
    '-c',
    `sh -c "$(echo ${script} | base64 -d)" 2>&1; exit 0`,
  ]);
  const refused = whyRefused(said);
  if (refused) throw new CopyRefused(refused);
  const version = saidIn(said, 'VERSION');
  if (!version) throw new Error(`It said: ${said.slice(-500)}`);
  const number = (name: string) => Number(saidIn(said, name) ?? 0);
  const [bytes, rss, limit, fork] = ['BYTES', 'RSS', 'LIMIT', 'FORK'].map(
    number,
  );
  return {
    database: 'all of it',
    own: false,
    tables: 0,
    bytes,
    major: version,
    leftOut: [],
    noted: [
      noteOf(
        'original_slowed',
        `it has ${counted(number('KEYS'), 'key')}, copied as they are at one moment. It holds ${sizeLabel(rss)} in memory${limit ? ` of the ${sizeLabel(limit)} it may have` : ''}, and may need up to as much again for the time it is read.`,
      ),
      noteOf(
        'original_slowed',
        `it does not answer for a moment when the copy begins${fork ? `, as when it saves its data (${Math.max(Math.round(fork / 1000), 1)} ms the last time)` : ''}.`,
      ),
      noteOf(
        'work_done_again',
        'work that waits in it is copied too, so the code of the copy may do it a second time, and its data stays as it is in the original.',
      ),
    ],
    tells: {
      FLUI_LIMIT_BYTES: String(limit),
      FLUI_FROM_FREE: String(number('FREE')),
      FLUI_FROM_RSS: String(rss),
    },
    // It holds the whole snapshot, and what is on its way.
    memory: { requests: bytes + 64 * MIB, limits: bytes * 2 + 256 * MIB },
    disk: { requests: bytes + 32 * MIB, limits: bytes * 2 + 64 * MIB },
  };
}

/** Redis and Valkey, which speak the same and are each copied into their own kind. */
export const REDIS_COPY: EngineCopy = {
  defaultPort: PORT,
  emptyBecause:
    'it may hold work that waits to be done, which the code of the copy would do a second time, and no step can make its data anonymous',
  look,
  signIn: (env) => ({
    'to.password': PASSWORDS.map((name) => env.get(name)).find(Boolean) ?? '',
  }),
  files: { 'send.lua': SEND, read: READ_SNAPSHOT, main: COPY },
  whyNot,
  howMuch: (log) => {
    const keys = saidIn(log, 'KEYS');
    return keys
      ? `${counted(Number(keys), 'key')}, ${size(saidIn(log, 'BYTES') ?? '0')}.`
      : '';
  },
};
