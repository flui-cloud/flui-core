import type * as k8s from '@kubernetes/client-node';
import { FLUI_SHARED_STORAGE_PATH } from '../infrastructure/clusters/constants/storage-conventions';
import { DATABASES, DATABASES_NAMESPACE } from './platform-databases.scripts';

export type MoveState =
  | 'checking'
  | 'moving'
  | 'moved'
  /** It could not start: nothing was touched. */
  | 'refused'
  /** It failed half way and everything is as before. */
  | 'back'
  /** Neither here nor there: a person has to look. */
  | 'stuck';

export interface DatabasesMove {
  state: MoveState;
  says: string;
  startedAt: string | null;
  changedAt: string | null;
}

export interface PlatformDatabasesView {
  /** `shared` is the volume the whole cluster uses, over the network. */
  place: 'server' | 'shared' | 'unknown';
  says: string;
  canMove: boolean;
  /** Why they cannot move now; null when they can, or are where they belong. */
  whyNot: string | null;
  /** The move under way, or the last one. */
  move: DatabasesMove | null;
  /** The files left on the shared volume by a move that went well. */
  earlierCopies: boolean;
  /** When Flui itself was last backed up: with the server goes its disk. */
  lastBackupAt: string | null;
}

/** A move that says nothing for this long is not going on any more. */
const SILENT_MS = 60 * 60 * 1000;

const claimOf = (volume: k8s.V1PersistentVolume): string | undefined =>
  volume.spec?.claimRef?.namespace === DATABASES_NAMESPACE
    ? volume.spec.claimRef.name
    : undefined;

const onShared = (volume: k8s.V1PersistentVolume): boolean =>
  (volume.spec?.hostPath?.path ?? volume.spec?.local?.path ?? '').startsWith(
    `${FLUI_SHARED_STORAGE_PATH}/`,
  );

const CLAIMS: readonly string[] = DATABASES.map(([, , claim]) => claim);

export function placeOf(
  volumes: k8s.V1PersistentVolume[],
): PlatformDatabasesView['place'] {
  const used = volumes.filter(
    (one) =>
      one.status?.phase === 'Bound' && CLAIMS.includes(claimOf(one) ?? ''),
  );
  if (used.length !== CLAIMS.length) return 'unknown';
  return used.some(onShared) ? 'shared' : 'server';
}

/** Left where they were by a move, which nothing uses any more. */
export const earlierCopiesIn = (volumes: k8s.V1PersistentVolume[]): string[] =>
  volumes
    .filter(
      (one) =>
        one.status?.phase === 'Released' &&
        one.spec?.persistentVolumeReclaimPolicy === 'Retain' &&
        CLAIMS.includes(claimOf(one) ?? '') &&
        onShared(one),
    )
    .map((one) => one.metadata?.name ?? '')
    .filter(Boolean);

export function moveIn(
  record: Record<string, string> | undefined,
): DatabasesMove | null {
  if (!record?.state) return null;
  return {
    state: record.state as MoveState,
    says: sentence(record.says ?? ''),
    startedAt: record.startedAt || null,
    changedAt: record.changedAt || null,
  };
}

export function underWay(move: DatabasesMove | null, now: number): boolean {
  if (move?.state !== 'checking' && move?.state !== 'moving') return false;
  return now - Date.parse(move.changedAt ?? '') < SILENT_MS;
}

const sentence = (said: string): string => {
  const whole = said.charAt(0).toUpperCase() + said.slice(1);
  return whole && !whole.endsWith('.') ? `${whole}.` : whole;
};

const SAYS: Record<PlatformDatabasesView['place'], string> = {
  server: "Flui's own databases are on the disk of its server.",
  shared:
    "Flui's own databases are on the shared volume, which is reached over the network and slower than the disk of the server.",
  unknown: "Where Flui's own databases are could not be read.",
};

export function viewOf(found: {
  volumes: k8s.V1PersistentVolume[];
  record: Record<string, string> | undefined;
  /** How many operations of this installation are not over. */
  busy: number;
  lastBackupAt: Date | null;
  now: number;
}): PlatformDatabasesView {
  const place = placeOf(found.volumes);
  const move = moveIn(found.record);
  const whyNot = reasonAgainst(place, move, found.busy, found.now);
  return {
    place,
    says: SAYS[place],
    canMove: place === 'shared' && !whyNot,
    whyNot,
    move,
    earlierCopies:
      place === 'server' && earlierCopiesIn(found.volumes).length > 0,
    lastBackupAt: found.lastBackupAt?.toISOString() ?? null,
  };
}

function reasonAgainst(
  place: PlatformDatabasesView['place'],
  move: DatabasesMove | null,
  busy: number,
  now: number,
): string | null {
  if (place !== 'shared') return null;
  if (underWay(move, now)) return 'They are moving now.';
  if (move?.state === 'stuck') return move.says;
  if (busy === 0) return null;
  return busy === 1
    ? 'An operation is under way: wait until it ends.'
    : `${busy} operations are under way: wait until they end.`;
}
