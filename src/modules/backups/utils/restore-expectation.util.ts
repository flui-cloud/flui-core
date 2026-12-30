import { DbRestorePlan } from './db-restore-plan.util';

export interface RestoreExpectation {
  /** Up to when the data goes, when that is known. */
  restoresTo?: string;
  warning?: string;
}

export function readableUtc(at: Date): string {
  return `${at.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/** One text of several, each said once. */
export function saidOnce(...parts: Array<string | null | undefined>): string {
  return parts.reduce<string>(
    (text, part) =>
      !part || text.includes(part) ? text : [text, part].join(' ').trim(),
    '',
  );
}

/** What to say, before starting, of the data a restore brings back. */
export function whatToExpect(input: {
  plan: DbRestorePlan;
  copyAt: Date;
  /** The backup is one moment, with no changes to replay after it. */
  exact: boolean;
  requestedTarget: Date | null;
  entryWarning?: string | null;
}): RestoreExpectation {
  const until = upToWhen(input);
  const warning = saidOnce(input.entryWarning, until.warning);
  return { ...until, ...(warning ? { warning } : {}) };
}

function upToWhen({
  plan,
  copyAt,
  exact,
  requestedTarget,
}: Parameters<typeof whatToExpect>[0]): RestoreExpectation {
  const { unasked } = plan;
  const theCopy = { restoresTo: copyAt.toISOString() };
  if (plan.lostLog) {
    return {
      ...theCopy,
      warning:
        `The changes in progress when the copy of ${readableUtc(copyAt)} was taken are not in the backup storage. ` +
        (plan.originalStays
          ? 'The new database has the data of that copy. The original database did not answer, and it may still have them: ' +
            'keep it, and once it answers and its next backup is done, restore again.'
          : 'The new database has the data of that copy, and the changes made after it are not there.'),
    };
  }
  if (exact || plan.mode === 'as-of-backup') return unasked ? theCopy : {};
  if (plan.mode === 'latest' && plan.restoreSet) {
    return {
      ...theCopy,
      warning:
        `No change made after the copy of ${readableUtc(copyAt)} was saved, ` +
        'so the new database will be as it was then.',
    };
  }
  const moment =
    unasked && requestedTarget
      ? { restoresTo: requestedTarget.toISOString() }
      : {};
  if (plan.savedUpTo) {
    return {
      restoresTo: plan.savedUpTo.toISOString(),
      warning:
        `The last change in the backup storage is of ${readableUtc(plan.savedUpTo)}, before the moment you chose. ` +
        'The new database will have the changes saved by when it is made, and none from after that moment.',
    };
  }
  if (plan.endsBeforeMoment) {
    return {
      ...moment,
      warning:
        'The backup storage has nothing from the moment you chose on, ' +
        'so the new database has the last change that was saved before it.',
    };
  }
  if (plan.mayHaveLess) {
    return {
      ...moment,
      warning:
        'The original database could not be asked whether all its changes up to the moment you chose had been saved. ' +
        'Check that the last ones before it are in the new database.',
    };
  }
  if (!unasked || requestedTarget) return moment;
  return unasked.savedUpTo
    ? {
        restoresTo: unasked.savedUpTo.toISOString(),
        warning:
          'The original database could not be asked for its last changes, ' +
          `so the new one has those that had reached the backup storage by ${readableUtc(unasked.savedUpTo)}.`,
      }
    : {
        warning:
          'The original database could not be asked for its last changes, and Flui cannot tell up to when the backup storage has them. ' +
          'Check that the last ones you need are in the new database.',
      };
}
