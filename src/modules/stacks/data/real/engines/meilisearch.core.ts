import { createHmac } from 'node:crypto';
import { FILES } from '../../step-scripts.core';
import { CopyEngine, byScripts, notOlder, waitFor } from './copy-engine.core';
import { noteOf } from '../../../core/copy-notes.core';

/** What one answer of the original may hold: it is put together there in memory. */
const AT_A_TIME = 32_000_000;
const TRIES = 5;
/**
 * 300,000 documents that filled 1.2 GB were read and indexed again in 46
 * seconds, and in two minutes on a busy server. An index grows more slowly the
 * bigger it is.
 */
const MOST_GB = 1.1;
const MOST_BYTES = Math.floor(MOST_GB * 1024 ** 3);
const MOST_DOCUMENTS = 300_000;
const MOST = `${MOST_GB} GB or ${MOST_DOCUMENTS.toLocaleString('en-US')} documents`;

/** Its answers are one line of JSON with the fields in a fixed order, and its image has nothing that reads JSON. */
const SOURCE = [
  'set -euo pipefail',
  // By bytes: what is cut anywhere may begin in the middle of a character, and in such a line its sed finds nothing.
  'export LC_ALL=C',
  // curl ended with something no script here ends with: the original answered with an error, or nobody answered.
  `trap 'CODE=$?; case "$CODE" in [0-5]) ;; 22) echo FLUI_COPY_FAILED=source ;; *) echo FLUI_COPY_FAILED=gone ;; esac' EXIT`,
  // The look runs in the original, where nothing is written, not even the key it has already.
  `get() { printf 'Authorization: Bearer %s\\n' "\${MEILI_MASTER_KEY:-}" | curl -sS --fail --connect-timeout 10 -H @- "http://$FLUI_DB_HOST:$FLUI_DB_PORT$1" \${2:+-o /dev/null -w "$2"}; }`,
  'ask() { get "$@"; }',
  `if [ "$(ask /version '%{http_code}' 2> /dev/null || true)" = 403 ]; then refuse password; fi`,
  // `number <name>`: the first one of that name in what it reads.
  String.raw`number() { sed -n "s/^.*\"$1\":\([0-9][0-9]*\)[,}].*$/\1/p" | head -n 1; }`,
  String.raw`VERSION=$(ask /version | sed -n 's/^.*"pkgVersion":"\([0-9.]*\).*$/\1/p')`,
  'if [ -z "$VERSION" ]; then refuse unreachable; fi',
  `ids() { grep -o '"uid":"[^"]*"' | cut -d '"' -f 4 || true; }`,
  'LIST=$(ask "/indexes?limit=1000000")',
  `INDEXES=$(printf '%s' "$LIST" | ids)`,
  `STATS=$(ask /stats | sed 's/"fieldDistribution":{[^}]*}//g')`,
  'BYTES=$(echo "$STATS" | number databaseSize)',
  'USED=$(echo "$STATS" | number usedDatabaseSize)',
  `DOCUMENTS=$(echo "$STATS" | grep -o '"numberOfDocuments":[0-9]*' | cut -d : -f 2 | { N=0; while read -r HAS; do N=$((N + HAS)); done; echo "$N"; })`,
  // Written into it, a document would be sent to whoever makes its vectors.
  'for INDEX in $INDEXES; do',
  '  SETTINGS=$(ask "/indexes/$INDEX/settings")',
  `  if printf '%s' "$SETTINGS" | grep -o '"source":"[^"]*"' | grep -v '"userProvided"' > /dev/null; then refuse "outside $INDEX"; fi`,
  'done',
  'echo FLUI_COPY_DATABASE=meilisearch',
  'echo "FLUI_COPY_TABLES=$(echo "$INDEXES" | grep -c . || true)"',
  'echo "FLUI_COPY_BYTES=${BYTES:-0}"',
  `if [ "\${USED:-0}" -gt ${MOST_BYTES} ] || [ "$DOCUMENTS" -gt ${MOST_DOCUMENTS} ]; then refuse "big ${MOST}"; fi`,
];

const COPY = [
  ...SOURCE,
  'umask 077',
  'mkfifo /tmp/flui-end',
  String.raw`printf 'Authorization: Bearer %s\n' "$(cat ${FILES}/to.password)" > /tmp/flui-to`,
  // Said to whoever reads what it was asked for, who sees only that it ended.
  'ask() { get "$@" || { CODE=$?; echo "$CODE" > /tmp/flui-asked; return "$CODE"; }; }',
  // `tell <method> <path>`, with the body on its input.
  `tell() { curl -sS --connect-timeout 10 -X "$1" -H @/tmp/flui-to -H 'Content-Type: application/json' -T - "http://$FLUI_TO_HOST:$FLUI_TO_PORT$2"; }`,
  'over() {',
  String.raw`  TASK=$(sed -n 's/^{"taskUid":\([0-9]*\).*$/\1/p')`,
  '  if [ -z "$TASK" ]; then',
  '    case "$(cat /tmp/flui-asked 2> /dev/null || true)" in 22) fail source ;; ?*) fail gone ;; esac',
  '    tell GET /health < /dev/null > /dev/null 2>&1 || fail gone',
  '    fail refused',
  '  fi',
  '  BEGAN=""; TIMES=0',
  '  while :; do',
  '    SAID=$(tell GET "/tasks/$TASK" < /dev/null)',
  // With no room left it begins the same work again for ever, and never says that it failed.
  String.raw`    AT=$(printf '%s' "$SAID" | sed -n 's/^.*"startedAt":"\([^"]*\)".*$/\1/p')`,
  '    if [ "$AT" != "$BEGAN" ]; then BEGAN="$AT"; TIMES=$((TIMES + 1)); fi',
  '    if [ "$TIMES" -gt 4 ]; then fail stuck; fi',
  '    case "$SAID" in',
  `      *'"status":"succeeded"'*) return ;;`,
  `      *'"status":"enqueued"'* | *'"status":"processing"'*) sleep 1 ;;`,
  `      *no_space_left_on_device* | *'No space left'*) refuse room ;;`,
  `      '') fail gone ;;`,
  '      *) fail refused ;;',
  '    esac',
  '  done',
  '}',
  ...waitFor('tell GET /keys < /dev/null'),
  'if [ "${BYTES:-0}" -gt "$FLUI_MOST_BYTES" ]; then refuse room; fi',
  String.raw`COPY_VERSION=$(tell GET /version < /dev/null | sed -n 's/^.*"pkgVersion":"\([0-9.]*\).*$/\1/p')`,
  notOlder('VERSION', 'COPY_VERSION'),
  'ask /experimental-features | tell PATCH /experimental-features > /dev/null',
  String.raw`changed() { ask "/indexes/$INDEX" | sed -n 's/^.*"updatedAt":"\([^"]*\)".*$/\1/p'; }`,
  'documents() {',
  '  SEEN=$(changed)',
  '  STATS=$(ask "/indexes/$INDEX/stats" | sed \'s/"fieldDistribution".*//\')',
  '  COUNT=$(echo "$STATS" | number numberOfDocuments)',
  '  RAW=$(echo "$STATS" | number rawDocumentDbSize)',
  '  VECTORS=$(echo "$STATS" | number numberOfEmbeddings)',
  // As text: names and quotes around what is stored, and a dozen digits for each number of a vector.
  '  SIZE=$((RAW + RAW / 2 + ${VECTORS:-0} * ${DIMENSIONS:-0} * 12))',
  '  PAGE=1000000000',
  `  if [ "$SIZE" -gt ${AT_A_TIME} ]; then PAGE=$((COUNT * ${AT_A_TIME / 1000} / (SIZE / 1000) + 1)); fi`,
  '  OFFSET=0; TOTAL=""; WHOLE=yes',
  '  while [ "$OFFSET" -eq 0 ] || [ "$OFFSET" -lt "$TOTAL" ]; do',
  '    tail -c 100 < /tmp/flui-end > /tmp/flui-told &',
  '    TAIL=$!',
  // With what is in \`_vectors\`, which is otherwise left out even where nothing uses it.
  '    ask "/indexes/$INDEX/documents?limit=$PAGE&offset=$OFFSET&retrieveVectors=true" | tee /tmp/flui-end |',
  `      sed -e 's/^{"results"://' -e 's/,"offset":[0-9]*,"limit":[0-9]*,"total":[0-9]*}$//' |`,
  '      tell POST "/indexes/$INDEX/documents" | over',
  '    wait "$TAIL"',
  '    TOLD=$(number total < /tmp/flui-told)',
  '    if [ -z "$TOLD" ]; then fail source; fi',
  '    if [ "$TOLD" != "${TOTAL:-$TOLD}" ]; then WHOLE=""; fi',
  '    TOTAL=$TOLD',
  '    OFFSET=$((OFFSET + PAGE))',
  '  done',
  // One answer is the index at one moment. Several are only if nothing was written between them.
  '  if [ "$OFFSET" -ne "$PAGE" ] && [ "$SEEN" != "$(changed)" ]; then WHOLE=""; fi',
  '}',
  'for INDEX in $INDEXES; do',
  String.raw`  KEY=$(ask "/indexes/$INDEX" | sed -n 's/^.*"primaryKey":\(.*\)}$/\1/p')`,
  `  printf '{"uid":"%s","primaryKey":%s}' "$INDEX" "\${KEY:-null}" | tell POST /indexes | over`,
  '  SETTINGS=$(ask "/indexes/$INDEX/settings")',
  `  printf '%s' "$SETTINGS" | tell PATCH "/indexes/$INDEX/settings" | over`,
  `  DIMENSIONS=$(printf '%s' "$SETTINGS" | grep -o '"dimensions":[0-9]*' | cut -d : -f 2 | sort -n | tail -n 1) || DIMENSIONS=""`,
  '  TRY=1',
  '  documents',
  '  while [ -z "$WHOLE" ]; do',
  `    if [ "$TRY" -ge ${TRIES} ]; then refuse "changing $INDEX"; fi`,
  '    TRY=$((TRY + 1))',
  '    tell DELETE "/indexes/$INDEX/documents" < /dev/null | over',
  '    documents',
  '  done',
  // As many as the answer they came in said there were at that moment, whatever was written since.
  '  HAS=$(tell GET "/indexes/$INDEX/stats" < /dev/null | sed \'s/"fieldDistribution".*//\' | number numberOfDocuments)',
  '  if [ "$HAS" != "$TOTAL" ]; then fail "lost $INDEX"; fi',
  'done',
  // The same keys by what they may do. Each is worked out from its id and the key of the server, so it is another one.
  'LIST=$(ask "/keys?limit=1000000")',
  `for ID in $(printf '%s' "$LIST" | ids); do`,
  '  MADE=$(ask "/keys/$ID" |',
  `    sed -e 's/"key":"[0-9a-f]*",//' -e 's/,"createdAt":"[^"]*","updatedAt":"[^"]*"}$/}/' |`,
  '    tell POST /keys)',
  '  case "$MADE" in',
  // One that is over opens nothing, and cannot be made again.
  `    *'"key":"'* | *invalid_api_key_expires_at*) ;;`,
  '    *) fail refused ;;',
  '  esac',
  'done',
  'echo FLUI_COPY_DONE=yes',
];

export const MEILISEARCH: CopyEngine = {
  port: 7700,
  shell: 'sh',
  takesSteps: false,
  needs: 'MEILI_MASTER_KEY',
  look: [...SOURCE, 'echo "FLUI_COPY_MAJOR=$VERSION"'].join('\n'),
  copy: COPY.join('\n'),
  signIn: (first) => {
    const password = first('MEILI_MASTER_KEY');
    return password ? { user: '', database: 'meilisearch', password } : null;
  },
  noted: [
    noteOf(
      'what_is_copied',
      `Of Meilisearch, up to ${MOST}, the indexes are copied with their settings, their documents and what each key may do. The keys themselves are new, and an application that had one of them is given the new one. Expired keys, webhooks and chat settings are not copied.`,
    ),
    noteOf(
      'original_slowed',
      'Each index is as it was at one moment; one of more than about 30 MB has to be left alone while it is read, or the copy ends. What is written to the original meanwhile may take longer than usual.',
    ),
  ],
};

export const MEILISEARCH_COPY = byScripts(MEILISEARCH);

/** Run by the copy itself: the ids of its keys, which are those of the original. */
export const LIST_KEYS = String.raw`printf 'Authorization: Bearer %s\n' "$MEILI_MASTER_KEY" | curl -sS --fail -H @- "http://127.0.0.1:${MEILISEARCH.port}/keys?limit=1000000" | grep -o '"uid":"[0-9a-f-]*"' | cut -d '"' -f 4`;

const keyOf = (master: string, id: string): string =>
  createHmac('sha256', master).update(id).digest('hex');

/** Every key but the first is worked out from that one and its own id: the one of the copy for each of the original. */
export const keysInCopy = (
  ids: string[],
  { original, copy }: { original: string; copy: string },
): Map<string, string> =>
  new Map(ids.map((id) => [keyOf(original, id), keyOf(copy, id)]));
