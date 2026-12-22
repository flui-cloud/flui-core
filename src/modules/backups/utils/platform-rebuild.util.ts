import { OperationStep } from '../../infrastructure/servers/entities/infrastructure-operations.entity';

export type RebuildStepId =
  | 'find'
  | 'open'
  | 'create'
  | 'apply'
  | 'login'
  | 'ssh-ca'
  | 'zones'
  | 'plan'
  | 'rebuild'
  | 'verify'
  | 'close';

export type RebuildActor = 'flui' | 'you';

export interface RebuildStepDef {
  id: RebuildStepId;
  title: string;
  /** Who acts: Flui, or a person (passphrase, purchase, browser, decision). */
  who: RebuildActor;
  irreversible: boolean;
}

export const REBUILD_STEP_DEFS: readonly RebuildStepDef[] = [
  {
    id: 'find',
    title: 'Find the platform backup in its bucket and download it',
    who: 'flui',
    irreversible: false,
  },
  {
    id: 'open',
    title: 'Check that it opens with your platform key',
    who: 'you',
    irreversible: false,
  },
  {
    id: 'create',
    title:
      'Create the new installation with the encryption key of the lost one',
    who: 'you',
    irreversible: true,
  },
  {
    id: 'apply',
    title: 'Turn the new installation into the lost one',
    who: 'flui',
    irreversible: true,
  },
  {
    id: 'login',
    title: "Sign in as the lost installation's administrator",
    who: 'you',
    irreversible: false,
  },
  {
    id: 'ssh-ca',
    title:
      "Have the servers that outlived the lost installation trust the new one's SSH key",
    who: 'flui',
    irreversible: true,
  },
  {
    id: 'zones',
    title: 'Give the new control cluster the domains the lost one served',
    who: 'flui',
    irreversible: true,
  },
  {
    id: 'plan',
    title: 'See what bringing the applications back will do',
    who: 'flui',
    irreversible: false,
  },
  {
    id: 'rebuild',
    title: 'Bring back the applications of the lost control cluster',
    who: 'flui',
    irreversible: true,
  },
  {
    id: 'verify',
    title: 'Check that the applications run and answer',
    who: 'flui',
    irreversible: false,
  },
  {
    id: 'close',
    title:
      'Delete the downloaded backup, clean up what is left of the lost installation, close the record',
    who: 'you',
    irreversible: true,
  },
];

/**
 * The steps the new installation records, from the one that makes it the lost
 * installation onwards: before it, there is no installation to record them on.
 */
export const OPERATION_STEP_OF: Readonly<
  Partial<Record<RebuildStepId, OperationStep>>
> = {
  apply: OperationStep.REBUILD_APPLY,
  login: OperationStep.REBUILD_LOGIN,
  'ssh-ca': OperationStep.REBUILD_SSH_CA,
  zones: OperationStep.REBUILD_ZONES,
  plan: OperationStep.REBUILD_PLAN,
  rebuild: OperationStep.REBUILD_APPLICATIONS,
  verify: OperationStep.REBUILD_VERIFY,
  close: OperationStep.REBUILD_CLOSE,
};

export const RECORDED_STEPS: readonly RebuildStepId[] = REBUILD_STEP_DEFS.map(
  (s) => s.id,
).filter((id) => OPERATION_STEP_OF[id]);

export function isRecordedStep(step: string): step is RebuildStepId {
  return (RECORDED_STEPS as readonly string[]).includes(step);
}

export interface RebuildStepError {
  step: RebuildStepId;
  message: string;
  at: string;
}

/** What the operation's metadata keeps about the rebuild. */
export interface RebuildOperationState {
  /** The id of the rebuild on the computer that ran it, so the two records meet. */
  id: string;
  lostClusterId: string;
  takenAt: string | null;
  done: Partial<Record<RebuildStepId, string>>;
  error?: RebuildStepError | null;
}

type Moment = Date | string | null;

export interface RebuildOperationRow {
  id: string;
  status: string;
  startedAt?: Moment;
  completedAt?: Moment;
  resourceId?: string | null;
  resourceName?: string | null;
  metadata: { rebuild?: RebuildOperationState } & Record<string, unknown>;
}

export interface PlatformRebuildView {
  operationId: string;
  rebuildId: string;
  lostClusterId: string;
  newClusterId: string | null;
  newClusterName: string | null;
  takenAt: string | null;
  completed: boolean;
  startedAt: string | null;
  completedAt: string | null;
  steps: Array<RebuildStepDef & { number: number; done: boolean; at?: string }>;
  /** The first step not done, or null once every one is. */
  next: (RebuildStepDef & { number: number }) | null;
  error: RebuildStepError | null;
}

const iso = (v?: Moment): string | null =>
  v ? new Date(v).toISOString() : null;

/** Everything before the first recorded step was done on the computer that ran it. */
export function rebuildView(row: RebuildOperationRow): PlatformRebuildView {
  const state = row.metadata.rebuild as RebuildOperationState;
  const steps = REBUILD_STEP_DEFS.map((def, i) => {
    const at = OPERATION_STEP_OF[def.id]
      ? state.done[def.id]
      : (iso(row.startedAt) ?? undefined);
    return { ...def, number: i + 1, done: !!at, ...(at ? { at } : {}) };
  });
  const next = steps.find((s) => !s.done);
  return {
    operationId: row.id,
    rebuildId: state.id,
    lostClusterId: state.lostClusterId,
    newClusterId: row.resourceId ?? null,
    newClusterName: row.resourceName ?? null,
    takenAt: state.takenAt,
    completed: row.status === 'COMPLETED',
    startedAt: iso(row.startedAt),
    completedAt: iso(row.completedAt),
    steps,
    next: next
      ? {
          id: next.id,
          title: next.title,
          who: next.who,
          irreversible: next.irreversible,
          number: next.number,
        }
      : null,
    error: state.error ?? null,
  };
}

export interface RebuildProgress {
  state: RebuildOperationState;
  currentStep: OperationStep | null;
  currentStepIndex: number;
  progress: number;
  completed: boolean;
}

/**
 * The operation after a step is reported: done clears an error on that step,
 * a failure is kept beside it and moves nothing forward.
 */
export function reportStep(
  state: RebuildOperationState,
  step: RebuildStepId,
  outcome: { error?: string | null; at: Date },
): RebuildProgress {
  const at = outcome.at.toISOString();
  const next: RebuildOperationState = outcome.error
    ? { ...state, error: { step, message: outcome.error, at } }
    : {
        ...state,
        done: { ...state.done, [step]: state.done[step] ?? at },
        error: state.error?.step === step ? null : (state.error ?? null),
      };
  const pending = RECORDED_STEPS.findIndex((s) => !next.done[s]);
  const doneCount = RECORDED_STEPS.filter((s) => next.done[s]).length;
  return {
    state: next,
    currentStep:
      pending === -1
        ? null
        : (OPERATION_STEP_OF[RECORDED_STEPS[pending]] ?? null),
    currentStepIndex: pending === -1 ? RECORDED_STEPS.length : pending,
    progress: Math.round((doneCount / RECORDED_STEPS.length) * 100),
    completed: pending === -1,
  };
}

/** The step list an operation view shows, one entry per recorded step. */
export function rebuildOperationSteps(): Array<{
  step: OperationStep;
  description: string;
  weight: number;
}> {
  const weight = Math.floor(100 / RECORDED_STEPS.length);
  return RECORDED_STEPS.map((id, i) => ({
    step: OPERATION_STEP_OF[id] as OperationStep,
    description: REBUILD_STEP_DEFS.find((d) => d.id === id)!.title,
    weight:
      i === RECORDED_STEPS.length - 1
        ? 100 - weight * (RECORDED_STEPS.length - 1)
        : weight,
  }));
}
