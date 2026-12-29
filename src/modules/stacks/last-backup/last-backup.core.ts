import { randomUUID } from 'node:crypto';
import type { LastBackup } from '../../backups/services/last-backups.service';
import type { DumpContents } from '../../backups/services/logical-dump-postgres.util';
import { dumpLabel } from '../../backups/services/logical-dump.util';
import {
  StackInstanceState,
  isWanted,
} from '../core/stack-instance-state.core';
import type { InstanceData } from '../data/instance-data.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';

/** One database that has to be stored before its instance goes. */
export interface LastBackupOf {
  applicationId: string;
  name: string;
  engine: LastBackup['engine'];
  /** The database it was made after, whose backups go where this one does. */
  sourceId: string;
  destinationId: string;
  destination: string;
}

/** Written with the request for its removal, and never changed by whoever works on it. */
export type LastBackupAsked =
  | {
      at: string;
      /** In whose name, looked at again before each try. */
      by: string;
      keyId?: string;
      /** Flui asked for it, as the previews of its stack are set up. */
      auto?: true;
      /** The name of the stack, for whoever finds the backup later. */
      stack: string | null;
      of: LastBackupOf[];
      /** Why none can be made: it waits for a person. */
      cannot?: string;
    }
  /** It goes without one: why, unless a person said so. */
  | { at: string; without: string | null };

export type LastBackupWanted = Extract<LastBackupAsked, { of: unknown }>;

export const isWantedBackup = (
  asked: LastBackupAsked | null | undefined,
): asked is LastBackupWanted => !!asked && 'of' in asked;

/** The one try at a database that is going on, or is being cleared away. */
export interface LastBackupTry {
  id: string;
  /** The space made for it. */
  place: string;
  since: string;
}

export interface LastBackupRun {
  /** Of the backup and of its run, chosen before anything is made of them. */
  id: string;
  jobId: string;
  label: string;
  tries: number;
  now?: LastBackupTry;
  /** Why the last try came to nothing. */
  failed?: string;
  /** Another try would end the same way. */
  final?: true;
  notBefore?: string;
  /** The storage has it, this big. */
  bytes?: number;
  contents?: DumpContents;
  /** What the storage has of it since an earlier request, until this one is there too. */
  earlier?: Pick<LastBackup, 'id' | 'jobId'>;
}

/** A label names a file: never the one of an earlier run, which may still be good. */
export function newRun(than?: string): LastBackupRun {
  let at = Date.now();
  let label = dumpLabel(new Date(at));
  while (label === than) {
    at += 1000;
    label = dumpLabel(new Date(at));
  }
  return { id: randomUUID(), jobId: randomUUID(), label, tries: 0 };
}

/** What is made of them. Only whoever holds the instance writes it. */
export interface LastBackupWork {
  /** The request it is for. */
  asked: string;
  of: Record<string, LastBackupRun>;
  /** Nothing more is tried until a person asks again. */
  gaveUp?: string;
  /** Nothing of the instance has to wait for it any more. */
  over?: true;
}

/** As it is named among what a removal left, or waits for. */
export const LAST_BACKUP = 'last backup';

export const TRIES = 3;
const PAUSES_MS = [2 * 60_000, 10 * 60_000];
export const nextTry = (tries: number, now: Date): string =>
  new Date(now.getTime() + (PAUSES_MS[tries - 1] ?? 0)).toISOString();

/** Longer than its job may take, and shorter than a job that is over is kept. */
export const TRY_ENDS_MS = 4 * 3_600_000;

const GIB = 1024 ** 3;
const MOST_BYTES = 20 * GIB;
/** A dump is no bigger than what its database may hold, and what lies about that stops here. */
export const mostBytesOf = (volumeBytes: number): number =>
  Math.min(Math.max(volumeBytes, GIB), MOST_BYTES);

/**
 * The same request goes on where it was. A new one takes everything again,
 * beside what was stored for the one before: that is older, and still the only
 * one until the new one is there. What was not stored is written over. Once
 * nothing waits for it any more it stays so.
 */
export function workFor(
  asked: LastBackupWanted,
  before: LastBackupWork | undefined,
): LastBackupWork {
  if (before?.asked === asked.at) return before;
  if (before?.over) return { ...before, asked: asked.at };
  const of: LastBackupWork['of'] = {};
  for (const [app, run] of Object.entries(before?.of ?? {})) {
    const { id, jobId, label, now, bytes } = run;
    const isStored = bytes !== undefined;
    const earlier = isStored ? { id, jobId } : run.earlier;
    // What the last try left goes first.
    of[app] = {
      ...(isStored ? newRun(label) : { id, jobId, label, tries: 0 }),
      ...(earlier ? { earlier } : {}),
      ...(now ? { now, failed: 'It was asked for again.' } : {}),
    };
  }
  return { asked: asked.at, of };
}

type Seen = Pick<StackInstanceEntity, 'state' | 'dataWanted'> &
  Partial<Pick<StackInstanceEntity, 'remains'>>;

/**
 * Its removal stands still for a person: no backup can be made, none could, or
 * what went wrong around it lasted too long.
 */
export function whyLastBackupWaits(
  { state, dataWanted, remains }: Seen,
  data: Pick<InstanceData, 'lastBackup'> | null,
): string | null {
  const asked = dataWanted?.lastBackup;
  if (!isWantedBackup(asked)) return null;
  if (isWanted(state) || state === StackInstanceState.REMOVED) return null;
  const work = data?.lastBackup;
  const mine = work?.asked === asked.at ? work : undefined;
  if (mine?.over) return null;
  const why = asked.cannot ?? mine?.gaveUp;
  if (why || state === StackInstanceState.REMOVING) return why ?? null;
  return (
    remains?.find((r) => r.kind === LAST_BACKUP)?.reason ??
    'Flui could not make the last backup of its data yet, and keeps trying.'
  );
}

/** It was asked for, and is not all in its storage yet. */
export function isLastBackupDue(
  { state, dataWanted }: Seen,
  data: Pick<InstanceData, 'lastBackup'> | null,
): boolean {
  const asked = dataWanted?.lastBackup;
  if (!isWantedBackup(asked) || state === StackInstanceState.REMOVED) {
    return false;
  }
  const work = data?.lastBackup;
  return !(work?.asked === asked.at && work.over);
}

export const LAST_BACKUP_CHOICES =
  'Ask for the removal again to try once more, or remove the instance without a last backup.';

/** On one that slept when its end came: woken once for it, so that its databases can be read. */
export interface WokenForBackup {
  at: string;
  /** Why it could not be woken. */
  reason?: string;
}

/**
 * On one that has to wake first: it goes with a last backup once it did,
 * whatever the settings of its stack say by then.
 */
export interface LeavesAwake {
  at: string;
  by: string;
  keyId?: string;
  /** Flui woke it at its end. Otherwise a person asked, and was told that it goes. */
  auto?: true;
}

/** A person was told that it goes, with a last backup, as soon as it is awake. */
export const isToldToGo = ({
  state,
  dataWanted,
}: Pick<StackInstanceEntity, 'state' | 'dataWanted'>): boolean =>
  isWanted(state) && !!dataWanted?.leaves && !dataWanted.leaves.auto;

/** What was begun for its last backup, or promised to a person, goes on also once the settings are turned off. */
export const isLastBackupBegun = (
  instance: Pick<StackInstanceEntity, 'state' | 'asleep' | 'dataWanted'>,
  since: Date,
): boolean => {
  const { asleep, dataWanted } = instance;
  return (
    isToldToGo(instance) ||
    !!asleep?.forLastBackup ||
    (!!dataWanted?.leaves &&
      Date.parse(dataWanted.leaves.at) >= since.getTime())
  );
};

/** Its end came, and only its last backup keeps it. */
export const sleepsPastItsEnd = ({
  state,
  asleep,
}: Pick<StackInstanceEntity, 'state' | 'asleep'>): boolean =>
  state === StackInstanceState.ASLEEP && !!asleep?.forLastBackup;

/** It was tried since that end came, and sleeps on: only a person changes that. */
export const isLeftAsleep = (
  asleep:
    | { forLastBackup?: WokenForBackup; gaveUpAt?: string }
    | null
    | undefined,
  due: Date,
): boolean => {
  const woken = asleep?.forLastBackup;
  if (!woken || Date.parse(woken.at) < due.getTime()) return false;
  return !!woken.reason || (asleep.gaveUpAt ?? '') >= woken.at;
};
