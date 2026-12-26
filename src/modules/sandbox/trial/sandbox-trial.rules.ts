import { isPlaceholderEmail } from '../../auth/utils/placeholder-email.util';
import {
  SandboxTrialCohort,
  SandboxTrialEntity,
  SandboxTrialState,
} from '../entities/sandbox-trial.entity';
import { SandboxTrialConfig } from '../sandbox.config';

export const DAY_MS = 24 * 60 * 60 * 1000;

type Trial = Pick<
  SandboxTrialEntity,
  | 'state'
  | 'cohort'
  | 'days'
  | 'startedAt'
  | 'endsAt'
  | 'endedAt'
  | 'remindersSent'
  | 'endNoticeAt'
> &
  Partial<
    Pick<SandboxTrialEntity, 'invitedAt' | 'suspendedAt' | 'suspendedReason'>
  >;

/**
 * The address one person's accounts share: GitHub, Google and a mailbox sign
 * in as three accounts, and a `+tag` makes a fourth from the same inbox. A
 * placeholder address belongs to nobody and keys nothing.
 */
export function trialEmailKey(email: string | null | undefined): string | null {
  const trimmed = email?.trim().toLowerCase();
  if (!trimmed?.includes('@') || isPlaceholderEmail(trimmed)) return null;
  const at = trimmed.lastIndexOf('@');
  const local = trimmed.slice(0, at).split('+')[0];
  const domain = trimmed.slice(at + 1);
  return local && domain ? `${local}@${domain}` : null;
}

export function cohortDays(
  cohort: SandboxTrialCohort,
  config: Pick<SandboxTrialConfig, 'days' | 'earlyDays'>,
): number {
  return cohort === SandboxTrialCohort.EARLY ? config.earlyDays : config.days;
}

/**
 * Whether an invitation still opens a space. Unused, until it expires; once its
 * trial runs, for as long as the trial does, also after an area was emptied.
 */
export function invitationStands(
  trial: Pick<SandboxTrialEntity, 'state' | 'invitedAt'>,
  inviteMs: number,
  now: Date,
): boolean {
  if (!trial.invitedAt) return false;
  if (trial.state === SandboxTrialState.ACTIVE) return true;
  return (
    (trial.state === SandboxTrialState.INVITED ||
      trial.state === SandboxTrialState.WAITING) &&
    trial.invitedAt.getTime() + inviteMs > now.getTime()
  );
}

export function hasStarted(trial: Pick<Trial, 'startedAt'>): boolean {
  return trial.startedAt !== null;
}

/** The first deploy: the clock starts and the end is fixed from the length. */
export function startTrial(
  trial: Pick<Trial, 'days'>,
  now: Date,
): Pick<Trial, 'state' | 'startedAt' | 'endsAt'> {
  return {
    state: SandboxTrialState.ACTIVE,
    startedAt: now,
    endsAt: new Date(now.getTime() + trial.days * DAY_MS),
  };
}

/** The area outlives the trial by the grace period, its applications stopped. */
export function areaDeadline(endsAt: Date, graceMs: number): Date {
  return new Date(endsAt.getTime() + graceMs);
}

/**
 * The reminder to send now, if any: the closest threshold already reached and
 * not yet mailed. A trial extended or started late can be past several at
 * once, and only the nearest one is worth a message.
 */
export function dueReminder(
  trial: Pick<Trial, 'state' | 'endsAt' | 'remindersSent'>,
  now: Date,
  reminderDays: number[],
): number | null {
  if (trial.state !== SandboxTrialState.ACTIVE || !trial.endsAt) return null;
  const left = trial.endsAt.getTime() - now.getTime();
  if (left <= 0) return null;
  const reached = reminderDays.filter(
    (d) => left <= d * DAY_MS && !trial.remindersSent.includes(d),
  );
  return reached.length > 0 ? Math.min(...reached) : null;
}

/** Sending the nearest reminder settles every farther one too. */
export function remindersAfter(
  sent: number[],
  mailed: number,
  reminderDays: number[],
): number[] {
  const settled = reminderDays.filter((d) => d >= mailed);
  return [...new Set([...sent, ...settled])].sort((a, b) => b - a);
}

export class TrialChangeError extends Error {
  constructor(
    readonly code:
      | 'TRIAL_NOT_STARTED'
      | 'TRIAL_END_IN_PAST'
      | 'TRIAL_CHANGE_EMPTY'
      | 'TRIAL_ALREADY_ENDED',
    message: string,
  ) {
    super(message);
  }
}

export interface TrialChange {
  days?: number;
  until?: Date;
}

/**
 * More time. Before the first deploy only a number of days makes sense, since
 * there is no end yet to move. After it, days count from the later of the
 * current end and now, so a trial that ended last week gets the full amount.
 * Either way the trial is active again and its reminders start over.
 */
export function extendTrial(
  trial: Trial,
  change: TrialChange,
  now: Date,
): Pick<
  Trial,
  | 'state'
  | 'days'
  | 'endsAt'
  | 'endedAt'
  | 'remindersSent'
  | 'endNoticeAt'
  | 'startedAt'
> {
  const days = change.days ?? 0;
  if (!change.until && days <= 0) {
    throw new TrialChangeError(
      'TRIAL_CHANGE_EMPTY',
      'Give a number of days above zero, or a date.',
    );
  }
  if (!trial.startedAt || !trial.endsAt) {
    if (change.until) {
      throw new TrialChangeError(
        'TRIAL_NOT_STARTED',
        'This trial has not started, so it has no end to move yet. Give a number of days instead.',
      );
    }
    return {
      state: trial.state,
      days: trial.days + days,
      endsAt: trial.endsAt,
      endedAt: trial.endedAt,
      remindersSent: trial.remindersSent,
      endNoticeAt: trial.endNoticeAt,
      startedAt: trial.startedAt,
    };
  }
  const base = Math.max(trial.endsAt.getTime(), now.getTime());
  const endsAt = change.until ?? new Date(base + days * DAY_MS);
  if (endsAt.getTime() <= now.getTime()) {
    throw new TrialChangeError(
      'TRIAL_END_IN_PAST',
      'The new end has to be in the future.',
    );
  }
  return {
    state: SandboxTrialState.ACTIVE,
    days: Math.ceil((endsAt.getTime() - trial.startedAt.getTime()) / DAY_MS),
    endsAt,
    endedAt: null,
    remindersSent: [],
    endNoticeAt: null,
    startedAt: trial.startedAt,
  };
}

/**
 * The end, early or on time. A trial that never started ends too: its person
 * keeps their account but cannot deploy.
 */
export function endTrial(
  trial: Pick<Trial, 'state' | 'endsAt'>,
  now: Date,
): Pick<Trial, 'state' | 'endsAt' | 'endedAt'> {
  if (trial.state === SandboxTrialState.ENDED) {
    throw new TrialChangeError(
      'TRIAL_ALREADY_ENDED',
      'This trial has already ended.',
    );
  }
  const endsAt =
    trial.endsAt && trial.endsAt.getTime() < now.getTime() ? trial.endsAt : now;
  return { state: SandboxTrialState.ENDED, endsAt, endedAt: now };
}

/** A bare date means through that day, not its first second. */
export function endOfDay(until: string | undefined): Date | undefined {
  if (!until) return undefined;
  return /^\d{4}-\d{2}-\d{2}$/.test(until)
    ? new Date(`${until}T23:59:59.999Z`)
    : new Date(until);
}

export interface TrialView {
  state: SandboxTrialState;
  cohort: SandboxTrialCohort;
  days: number;
  startedAt: string | null;
  endsAt: string | null;
  daysLeft: number;
  graceEndsAt: string | null;
  graceDays: number;
  invitationEndsAt: string | null;
  suspendedAt: string | null;
  suspendedReason: string | null;
}

export function trialView(
  trial: Trial,
  { graceMs, inviteMs }: Pick<SandboxTrialConfig, 'graceMs' | 'inviteMs'>,
  now: Date,
): TrialView {
  const unused =
    trial.state === SandboxTrialState.INVITED ||
    trial.state === SandboxTrialState.WAITING;
  const endsAt = trial.endsAt;
  let daysLeft = trial.days;
  if (trial.state === SandboxTrialState.ENDED) daysLeft = 0;
  else if (endsAt) {
    daysLeft = Math.max(
      0,
      Math.ceil((endsAt.getTime() - now.getTime()) / DAY_MS),
    );
  }
  return {
    state: trial.state,
    cohort: trial.cohort,
    days: trial.days,
    startedAt: trial.startedAt?.toISOString() ?? null,
    endsAt: endsAt?.toISOString() ?? null,
    daysLeft,
    graceEndsAt:
      trial.state === SandboxTrialState.ENDED && endsAt
        ? areaDeadline(endsAt, graceMs).toISOString()
        : null,
    graceDays: Math.round(graceMs / DAY_MS),
    invitationEndsAt:
      unused && trial.invitedAt
        ? new Date(trial.invitedAt.getTime() + inviteMs).toISOString()
        : null,
    suspendedAt: trial.suspendedAt?.toISOString() ?? null,
    suspendedReason: trial.suspendedReason ?? null,
  };
}
