import { MariadbTarget } from './mariadb-pitr.util';
import {
  MariadbPods,
  execInDatabase,
  execInShipper,
  listRepository,
  mariadbClient,
  queryDatabase,
} from './mariadb-pitr-exec.util';
import { serverTlsScript, utcIso } from './mariadb-pitr-scripts.util';

const UNREADABLE = 'FLUI_LOGS_UNREADABLE';

/** The first changes travel within a minute or two of the copy they follow. */
const FIRST_LOG_GRACE_MS = 15 * 60_000;

// The kind of backup is chosen once, when the backup is created.
const TOO_OLD_REMEDY =
  'Delete this backup and create it again, and Flui will take scheduled ' +
  'dumps instead; the copies already taken are kept.';

const NOT_ARRIVING_REMEDY =
  'Check that the backup destination answers and still accepts new files; if ' +
  'it does, restart the database, which also restarts what copies its changes.';

/**
 * Asks the server for the first event of its log, with the shipper's own
 * reader. Only the reader knows which servers it follows: an 11.3 one reads
 * 11.8 and not 12.3, so comparing version numbers would refuse pairs that work.
 */
export function readerProbeScript(host: string, port: number): string {
  const login = `--host=${host} --port=${port} --user=root --password="$MARIADB_ROOT_PASSWORD"`;
  return [
    serverTlsScript(host, port),
    `LOG="$(mariadb ${login} -N -B -e 'SHOW BINARY LOGS' 2>/dev/null | tail -1 | awk '{print $1}')"`,
    '[ -n "$LOG" ] || exit 0',
    `SAID="$(timeout 20 mariadb-binlog --read-from-remote-server ${login} --stop-position=5 "$LOG" 2>&1 >/dev/null)"`,
    `case "$SAID" in *"reported unrecognized"*) echo ${UNREADABLE} ;; esac`,
  ].join('\n');
}

/** Why the shipper can never follow this server, or null — also when it could not be asked. */
export async function unreadableServer(
  k8s: MariadbPods,
  target: MariadbTarget,
): Promise<string | null> {
  const said = await execInShipper(
    k8s,
    target,
    readerProbeScript(target.host, target.port),
  ).catch(() => '');
  if (!said?.includes(UNREADABLE)) return null;
  const version = await queryDatabase(k8s, target, 'SELECT VERSION()');
  const number = /^[\d.]+/.exec(version ?? '')?.[0];
  return (
    `This database runs MariaDB${number ? ` ${number}` : ''}, and the backup companion installed ` +
    'beside it is too old to follow it: a full copy can be taken, but the ' +
    'changes made after it cannot be saved.'
  );
}

/** What the changes still here take, and the size and free room of where they are, in KiB. */
export const LOGS_FILLING_SCRIPT = (client: string): string =>
  [
    `LOGS="$(${client} -e 'SELECT @@log_bin_basename' 2>/dev/null | tail -1)"`,
    '[ -n "$LOGS" ] || exit 0',
    `KEPT="$(du -k "$LOGS".[0-9]* 2>/dev/null | awk '{ n += $1 } END { print n + 0 }')"`,
    `df -Pk "$(dirname "$LOGS")" 2>/dev/null | awk -v kept="$KEPT" 'NR == 2 { print "FLUI_LOGS", kept, $2, $4 }'`,
  ].join('\n');

/** The limit is lifted while a backup copies the changes, so nobody else would say it. */
export function logsFillingProblem(said: string): string | null {
  const [kept, size, free] = (
    /FLUI_LOGS (\d+) (\d+) (\d+)/.exec(said)?.slice(1) ?? []
  ).map(Number);
  if (!size || free > size * 0.15 || kept < size * 0.1) return null;
  const gb = (kib: number) => `${(kib / 1024 ** 2).toFixed(1)} GB`;
  return (
    `The storage of this database is ${Math.round((1 - free / size) * 100)}% full, and ` +
    `${gb(kept)} of its ${gb(size)} are changes kept until the backup destination has them. ` +
    'That way nothing that can be restored is lost, but a full ' +
    'disk stops the database: check that the backup destination answers and ' +
    'accepts new files, or give the database more storage.'
  );
}

export async function logShippingProblem(
  k8s: MariadbPods,
  target: MariadbTarget,
): Promise<string | null> {
  const unreadable = await unreadableServer(k8s, target);
  if (unreadable) return `${unreadable} ${TOO_OLD_REMEDY}`;
  return notArriving(k8s, target);
}

export async function logsFillingNotice(
  k8s: MariadbPods,
  target: MariadbTarget,
): Promise<string | null> {
  const said = await execInDatabase(
    k8s,
    target,
    LOGS_FILLING_SCRIPT(mariadbClient(target)),
  );
  // A full disk stops the database too: no answer is not room.
  if (!said?.includes('FLUI_LOGS'))
    throw new Error('its disk was not measured');
  return logsFillingProblem(said);
}

async function notArriving(
  k8s: MariadbPods,
  target: MariadbTarget,
): Promise<string | null> {
  const listing = await listRepository(k8s, target).catch(() => null);
  if (!listing) return null;
  const { bases, logs } = listing;
  const lastCopy = Date.parse(utcIso(bases.at(-1)?.at) ?? '');
  // eslint-disable-next-line sonarjs/no-inverted-boolean-check -- also true of what is not a number
  if (logs.length || !(Date.now() - lastCopy > FIRST_LOG_GRACE_MS)) return null;
  return (
    'No change made after the last full copy has reached the backup storage, ' +
    `so only the copies themselves can be restored. ${NOT_ARRIVING_REMEDY}`
  );
}
