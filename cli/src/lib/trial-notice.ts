import type { TrialView } from './sandbox-client';

export const TRIAL_NOTICE_PREFERENCE = 'trialNoticeShownOn';

const day = (iso: string | null): string => (iso ? iso.slice(0, 10) : '?');

/** One line on where a guest's trial stands, or null when there is none. */
export function trialLine(trial: TrialView | null | undefined): string | null {
  if (!trial) return null;
  switch (trial.state) {
    case 'invited':
    case 'waiting':
      return `Trial: ${trial.days} days, counted from your first deploy.`;
    case 'active': {
      const left = trial.daysLeft === 1 ? '1 day' : `${trial.daysLeft} days`;
      return `Trial: ${left} left, until ${day(trial.endsAt)}.`;
    }
    case 'ended':
      return (
        `Trial ended on ${day(trial.endsAt)}. Your applications are stopped and kept until ` +
        `${day(trial.graceEndsAt)}: read them and download their databases before then.`
      );
    default:
      return null;
  }
}

/** Worth saying unasked: the last week, or the end. */
export function trialNeedsNotice(trial: TrialView | null | undefined): boolean {
  if (!trial) return false;
  if (trial.state === 'ended') return true;
  return trial.state === 'active' && trial.daysLeft <= 7;
}

/** At most once a day, so a guest who signs in often is not told every time. */
export function trialNoticeDue(
  lastShownOn: string | null,
  now = new Date(),
): boolean {
  return lastShownOn !== now.toISOString().slice(0, 10);
}
