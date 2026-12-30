import { isWanted } from '../core/stack-instance-state.core';
import type { InstanceData } from '../data/instance-data.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import { isWaking } from '../sleep/instance-sleep.core';
import {
  LAST_BACKUP_CHOICES,
  isLastBackupDue,
  isToldToGo,
  isWantedBackup,
  whyLastBackupWaits,
} from './last-backup.core';

export type LastBackupState = 'going' | 'blocked' | 'waking' | 'asleep';

export interface LastBackupView {
  state: LastBackupState;
  reason: string | null;
  databases: { name: string; destination: string; stored: boolean }[];
  /** Flui asked for it, as the previews of its stack are set up. */
  automatic: boolean;
}

type Seen = Pick<StackInstanceEntity, 'state' | 'dataWanted' | 'asleep'> &
  Partial<Pick<StackInstanceEntity, 'remains'>>;

/** What keeps an instance there after somebody, or its own end, asked for its removal. Null when no last backup does. */
export function lastBackupView(
  instance: Seen,
  data: Pick<InstanceData, 'lastBackup'> | null,
): LastBackupView | null {
  const { state, asleep, dataWanted } = instance;
  if (isWanted(state)) {
    const woken = asleep?.forLastBackup;
    if (!woken) return null;
    const waking = isWaking(instance);
    return {
      state: waking ? 'waking' : 'asleep',
      reason: waking
        ? null
        : `Its end came and it could not be woken for its last backup, so it stays. ${woken.reason ?? 'It did not come up.'} Remove it with a last backup to try again, or remove it without one.`,
      databases: [],
      automatic: !isToldToGo(instance),
    };
  }
  const asked = dataWanted?.lastBackup;
  if (!isWantedBackup(asked) || !isLastBackupDue(instance, data)) return null;
  const waits = whyLastBackupWaits(instance, data);
  const work = data?.lastBackup;
  const mine = work?.asked === asked.at ? work.of : {};
  const failed = Object.values(mine).find((run) => run.failed)?.failed;
  return {
    state: waits ? 'blocked' : 'going',
    reason: waits ? `${waits} ${LAST_BACKUP_CHOICES}` : (failed ?? null),
    databases: asked.of.map(({ applicationId, name, destination }) => ({
      name,
      destination,
      stored: mine[applicationId]?.bytes !== undefined,
    })),
    automatic: !!asked.auto,
  };
}
