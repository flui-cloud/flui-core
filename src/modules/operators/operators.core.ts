export const RUN_STATUS = {
  QUEUED: 'queued',
  RUNNING: 'running',
  /** It asked for a change: what became of it is on the request. */
  ASKED: 'asked',
  DONE: 'done',
  SKIPPED: 'skipped',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
} as const;

export type RunStatus = (typeof RUN_STATUS)[keyof typeof RUN_STATUS];

export const WATCHES = ['crash', 'alert'] as const;
export type Watch = (typeof WATCHES)[number];

export type TriggerKind = Watch | 'person';

/** Why a run did not start, or did not get to its end. */
export const RUN_REASON = {
  OVER: 'over',
  GAVE_UP: 'gave_up',
  REFUSED: 'refused_before',
  BUDGET: 'budget',
  DAILY_RUNS: 'daily_runs',
  WAITED_TOO_LONG: 'waited_too_long',
  NO_ACCESS: 'no_access',
  SUSPENDED: 'suspended',
  INTERRUPTED: 'interrupted',
  NO_MODEL: 'no_model',
  NO_ANSWER: 'no_answer',
} as const;

export type RunReason = (typeof RUN_REASON)[keyof typeof RUN_REASON];

export const SUSPENDED_BY = {
  PERSON: 'person',
  OWNER_BLOCKED: 'owner_blocked',
  KEY_REVOKED: 'key_revoked',
} as const;

export type SuspendedBy = (typeof SUSPENDED_BY)[keyof typeof SUSPENDED_BY];

export interface OperatorLimits {
  runsPerDay: number;
  tokensPerDay: number;
  triesPerProblem: number;
  pauseMinutes: number;
}

export const LIMIT_BOUNDS: Record<
  keyof OperatorLimits,
  { min: number; max: number; usual: number }
> = {
  runsPerDay: { min: 1, max: 100, usual: 20 },
  tokensPerDay: { min: 10_000, max: 5_000_000, usual: 300_000 },
  triesPerProblem: { min: 1, max: 5, usual: 2 },
  pauseMinutes: { min: 5, max: 1_440, usual: 30 },
};

export const OPERATORS_PER_PERSON = 10;
/** Runs under way at once in the whole installation, whoever they belong to. */
export const RUNS_AT_ONCE = 2;
export const QUEUE_PATIENCE_MS = 6 * 3_600_000;
export const DAY_MS = 86_400_000;
export const RUN_LEASE_S = 180;
export const STARTS_MAX = 2;
export const RUNS_KEPT_DAYS = 90;

export interface RunTrigger {
  kind: TriggerKind;
  title: string;
  detail?: string | null;
  severity?: string | null;
  /** The diagnosis or the alert it started from. */
  ref?: string | null;
  at?: string | null;
}

/** What it is told to conclude, in fields rather than prose. */
export interface RunConclusion {
  headline: string;
  cause: string | null;
  advice: string | null;
  verdict: 'nothing_to_do' | 'needs_person' | 'asked';
}

export interface LookedAt {
  tool: string;
  label: string;
  ok: boolean;
  at: string;
}

/** Everything a decision to start one run is made on, read in one statement. */
export interface RunFacts {
  kind: TriggerKind;
  /** It had started already, and the copy that had it went away. */
  resumed: boolean;
  queuedAt: Date;
  limits: OperatorLimits;
  startedToday: number;
  tokensToday: number;
  /** How many times this problem came back in the last day after somebody looked. */
  triesToday: number;
  /** Somebody said no to a change for this same problem in the last day. */
  refusedToday: boolean;
  /** When this Operator last finished on this application. */
  lastOwnEnd: Date | null;
  /** When a change any Operator asked for last ended on this application. */
  lastChangeEnd: Date | null;
  /** A change asked by any Operator still waits for an answer, or is being carried out, here. */
  changeOpen: boolean;
  stillThere: boolean;
  runningHere: boolean;
  runningOwn: boolean;
}

export type RunDecision =
  | { go: true }
  | { go: false; wait: true }
  | { go: false; wait: false; reason: RunReason };

const WAIT = { go: false, wait: true } as const;
const skip = (reason: RunReason) =>
  ({ go: false, wait: false, reason }) as const;

/**
 * Whether a queued run starts now. An action that brings back the alarm it was
 * for, or two Operators on one application, end here: they wait for each other,
 * leave the change time to work, look whether the problem is still there, and
 * stop after a few tries counted between all of them.
 */
export function mayStart(facts: RunFacts, now: Date): RunDecision {
  const asked = facts.kind === 'person';
  if (facts.resumed) {
    return facts.runningHere || facts.runningOwn ? WAIT : { go: true };
  }
  if (!facts.stillThere) return skip(RUN_REASON.OVER);
  if (now.getTime() - facts.queuedAt.getTime() > QUEUE_PATIENCE_MS) {
    return skip(RUN_REASON.WAITED_TOO_LONG);
  }
  if (facts.startedToday >= facts.limits.runsPerDay) {
    return skip(RUN_REASON.DAILY_RUNS);
  }
  if (facts.tokensToday >= facts.limits.tokensPerDay) {
    return skip(RUN_REASON.BUDGET);
  }
  if (!asked && facts.refusedToday) return skip(RUN_REASON.REFUSED);
  if (!asked && facts.triesToday >= facts.limits.triesPerProblem) {
    return skip(RUN_REASON.GAVE_UP);
  }
  if (facts.runningHere || facts.runningOwn || facts.changeOpen) return WAIT;
  if (asked) return { go: true };
  const quietUntil = Math.max(
    facts.lastOwnEnd?.getTime() ?? 0,
    facts.lastChangeEnd?.getTime() ?? 0,
  );
  return now.getTime() - quietUntil < facts.limits.pauseMinutes * 60_000
    ? WAIT
    : { go: true };
}

/** A crash quotes what the application wrote, which not everybody who sees the application may read. */
export function shownTrigger(trigger: RunTrigger, data: boolean): RunTrigger {
  return data || trigger.kind !== 'crash'
    ? trigger
    : { ...trigger, title: 'It stopped working', detail: null };
}

export function usageSurface(operatorId: string): string {
  return `operator:${operatorId}`;
}

/** One change for each run, however many times the run is taken up again. */
export function runOperationKey(runId: string): string {
  return `operator-run:${runId}`;
}
