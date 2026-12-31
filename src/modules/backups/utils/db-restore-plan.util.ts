export type DbRestoreMode = 'latest' | 'as-of-backup' | 'point-in-time';

export interface DbRestorePlan {
  mode: DbRestoreMode;
  recoveryTargetTime?: Date;
  restoreSet?: string;
  /** Why a requested moment became "everything archived", when it did. */
  note?: string;
  /** Of the last change saved, when the moment asked for is after it. */
  savedUpTo?: Date;
  /** The log said that it ends before the moment asked for. */
  endsBeforeMoment?: boolean;
  /** Nobody can say whether the changes saved reach the moment asked for. */
  mayHaveLess?: boolean;
  /** The original could not be asked; with when the last change in the storage was saved, if that is known. */
  unasked?: { savedUpTo: Date | null };
  /** The log the copy ends in is not in the storage, so it comes back alone. */
  lostLog?: boolean;
  /** Flui still has the original: it did not answer, and may have what is missing. */
  originalStays?: boolean;
}

/**
 * What a database restore replays, decided once for every engine.
 *
 * No moment and the newest backup means everything that reached the
 * repository — the promise of continuous backup — not the base alone. A moment
 * at or after the newest archived change is the same thing: nothing archived
 * happened after it, and asking a recovery to stop at a moment it never meets
 * is an error for Postgres rather than "the end". That is true only when it is
 * planned, and changes go on arriving: an engine that ends quietly is given the
 * moment all the same, and the others are asked afterwards where they ended.
 * Only a backup chosen on purpose that is not the newest means that backup as
 * it stood.
 */
export function planDbRestore(input: {
  requestedTarget: Date | null;
  artifactEngineRef: string | null;
  artifactIsNewest: boolean;
  newestArchived: Date | null;
  /** The repository was read and holds no change after its bases. */
  noChangesArchived: boolean;
  replaysToEndWithoutTarget: boolean;
  now: Date;
}): DbRestorePlan {
  const latest = (note?: string): DbRestorePlan => {
    if (input.replaysToEndWithoutTarget) return { mode: 'latest', note };
    if (input.noChangesArchived && input.artifactEngineRef) {
      return { mode: 'latest', restoreSet: input.artifactEngineRef, note };
    }
    return {
      mode: 'latest',
      recoveryTargetTime: input.requestedTarget ?? input.now,
      note,
    };
  };

  const target = input.requestedTarget;
  if (target) {
    if (input.newestArchived && target >= input.newestArchived) {
      return {
        ...latest(
          `nothing reached the repository after ${input.newestArchived.toISOString()}, ` +
            `so ${target.toISOString()} is everything archived`,
        ),
        savedUpTo: input.newestArchived,
      };
    }
    return { mode: 'point-in-time', recoveryTargetTime: target };
  }
  if (input.artifactIsNewest || !input.artifactEngineRef) return latest();
  return { mode: 'as-of-backup', restoreSet: input.artifactEngineRef };
}
