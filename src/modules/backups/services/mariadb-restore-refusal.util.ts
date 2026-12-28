import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { RestoreRefusal } from './continuous-backup-engine.interface';
import { MariadbTarget } from './mariadb-pitr.util';
import {
  mayBeUnread,
  NOTHING_CHANGED,
  NOT_LAID_DOWN,
  STORAGE_UNREAD,
} from '../utils/restore-reasons.util';

export const RESTORE_CONTAINER = 'flui-mariadb-restore';

export const FULL_DISK = /no space left on device|errno:? 28/i;
export const NO_ANSWER =
  /StatusCode: 5\d\d|\b50[0234]\b|SlowDown|connection re(fused|set)|no such host|no route to host|i\/o timeout|deadline exceeded/i;

const READING = 'could not be read from the backup storage';
/** A companion that says it has listed the storage; an older one hides that it could not. */
const READ_WHOLE = 'The storage was read whole.';
const NOT_THERE =
  /no base backup had finished by|no base backup exists|no binary logs are in the repository|no binary log at or after|binary logs jump from|which is not in the repository/;

/** The refusals of restore.sh, in its order, each in words for the person. */
const SAID: Array<[RegExp, (m: RegExpExecArray) => string]> = [
  [
    /could not prepare the decryption key/,
    () => 'The key of this encrypted backup could not be used.',
  ],
  [
    /no base backup had finished by/,
    () =>
      'The backup storage has no copy from before the moment you chose. Choose a later one.',
  ],
  [
    /base backup \S+ finished at .* after the/,
    () => 'The copy it starts from was finished after the moment you chose.',
  ],
  [
    /no base backup exists/,
    () => 'No copy of this database could be found in the backup storage.',
  ],
  [
    /compressed with zstd, and this image/,
    () =>
      'The backup is compressed, and the backup companion of the new database is too old to open it.',
  ],
  [
    /could not be fetched|could not fetch the base/,
    () => `The copy ${READING}.`,
  ],
  [
    /base backup could not be extracted/,
    () => 'The copy could not be opened: it may be damaged.',
  ],
  [
    /records no binary log position|recorded position could not be read/,
    () =>
      'The copy does not say which changes come after it, so they cannot be added to it.',
  ],
  [
    /base backup could not be prepared/,
    () =>
      'The copy could not be made ready to start: it may be damaged, or of another version.',
  ],
  [
    /no binary logs are in the repository|no binary log at or after/,
    () =>
      'None of the changes made after the copy could be found in the backup storage.',
  ],
  [
    /binary logs jump from (\d+) to (\d+)/,
    ([, from, to]) =>
      `Some of the changes made after the copy are missing from the backup storage, between its files ${from} and ${to}, so those after them cannot be restored.`,
  ],
  [
    /could not fetch binlog\.(\d+)/,
    ([, file]) => `The changes in file ${file} ${READING}.`,
  ],
  [
    /restored base did not start/,
    () => 'The copy did not start, so no change was added to it.',
  ],
  [
    /replaying the binary logs failed/,
    () => 'The changes made after the copy could not all be added to it.',
  ],
  [
    /could not be given this installation's own credentials/,
    () =>
      'The restored data could not be given the password of the new database.',
  ],
];

const LOST_LOG =
  /the base backup ends inside (binlog\.\d+), which is not in the repository\./;

/** Nothing of the log itself is passed on: it may hold rows, or where the backups are. */
export function refusalFrom(logs: string): RestoreRefusal | null {
  const refused = /\[restore\] REFUSED: ([^\n]+)/.exec(logs)?.[1];
  // What a start finds after the one that broke off, not why that one did.
  if (!refused || /data directory is not empty/.test(refused)) return null;
  if (/backup storage could not be read/.test(refused)) {
    return { said: STORAGE_UNREAD, unread: true };
  }
  const missingLog = LOST_LOG.exec(refused)?.[1];
  const doubt = NOT_THERE.test(refused) && !refused.includes(READ_WHOLE);
  const said = missingLog
    ? 'The changes in progress when the copy was taken are not in the backup storage, so those made after it cannot be restored. ' +
      'If you chose a moment, restore without a time to bring back the copy itself.'
    : whatIsSaid(refused, logs);
  return {
    said: doubt ? mayBeUnread(said) : said,
    ...(missingLog ? { missingLog } : {}),
    ...(doubt ? { unread: true } : {}),
  };
}

function whatIsSaid(refused: string, logs: string): string {
  for (const [reason, say] of SAID) {
    const found = reason.exec(refused);
    if (!found) continue;
    if (FULL_DISK.test(logs)) {
      return 'There is no room for the data on the new database.';
    }
    const said = say(found);
    return said.includes(READING) && NO_ANSWER.test(logs)
      ? `${said.slice(0, -1)}: it did not answer. ${NOTHING_CHANGED}`
      : said;
  }
  return NOT_LAID_DOWN;
}

/** Looked for only once it has broken off, in the last start and in the one before it. */
export async function readRefusal(
  k8s: Pick<KubernetesService, 'listPodsByLabel' | 'getPodLogs'>,
  { kubeconfig, namespace, labelSelector }: MariadbTarget,
): Promise<RestoreRefusal | 'laid' | null> {
  const pods = await k8s.listPodsByLabel(kubeconfig, namespace, labelSelector);
  for (const pod of pods) {
    const at = pod.status?.initContainerStatuses?.find(
      ({ name }) => name === RESTORE_CONTAINER,
    );
    const broke =
      at?.restartCount ||
      at?.state?.terminated?.exitCode ||
      at?.lastState?.terminated?.exitCode;
    if (!broke) continue;
    if (at.ready) return 'laid';
    for (const previous of at.restartCount ? [false, true] : [false]) {
      const logs = await k8s
        .getPodLogs(
          kubeconfig,
          pod.metadata.name,
          namespace,
          RESTORE_CONTAINER,
          200,
          previous,
        )
        .catch(() => '');
      const refusal = refusalFrom(logs);
      if (refusal) return refusal;
    }
  }
  return null;
}
