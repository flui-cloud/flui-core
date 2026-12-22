import {
  REBUILD_STEP_DEFS,
  RebuildActor,
  RebuildStepDef,
} from 'src/modules/backups/utils/platform-rebuild.util';
import type { RebuildRecord, RebuildStepId } from './rebuild-record';

export type StepActor = RebuildActor;

export interface RebuildStep extends RebuildStepDef {
  /** The exact command for this step, filled from what earlier steps recorded. */
  command: (record: RebuildRecord) => string;
}

const fact = (r: RebuildRecord, step: RebuildStepId, key: string) =>
  r.steps[step]?.facts?.[key];

const bundleOf = (r: RebuildRecord) =>
  fact(r, 'open', 'bundle') ?? fact(r, 'find', 'bundle') ?? '<keybundle.age>';
const dumpOf = (r: RebuildRecord) =>
  fact(r, 'open', 'dump') ?? fact(r, 'find', 'dump') ?? '<flui-pg.dump.gz.enc>';

const COMMANDS: Record<RebuildStepId, RebuildStep['command']> = {
  find: () =>
    'flui backup platform download --bucket <bucket> --endpoint <endpoint>',
  open: (r) =>
    `flui backup platform restore --bundle ${bundleOf(r)} --dump ${dumpOf(r)} --check`,
  create: (r) =>
    `flui context create <new-profile> && flui context use <new-profile> && FLUI_RESTORE_ENCRYPTION_KEY=$(flui backup platform restore --bundle ${bundleOf(r)} --print-key) flui env create`,
  apply: (r) =>
    `flui backup platform apply --bundle ${bundleOf(r)} --dump ${dumpOf(r)}`,
  login: () => 'flui auth login',
  'ssh-ca': () => 'flui env hand-over-ssh-ca',
  zones: (r) =>
    `flui dns zone list, then flui dns zone assign <zone> --cluster ${fact(r, 'create', 'clusterId') ?? '<new-control-cluster>'}`,
  plan: () => 'flui cluster rebuild-control --plan',
  rebuild: () =>
    'flui cluster rebuild-control (add --force if the plan says there is not enough room)',
  verify: (r) =>
    `flui app list --cluster ${fact(r, 'plan', 'to') ?? fact(r, 'create', 'clusterId') ?? '<new-control-cluster>'}`,
  close: (r) => {
    const files = [fact(r, 'find', 'bundle'), fact(r, 'find', 'dump')].filter(
      Boolean,
    );
    return files.length
      ? `rm ${files.join(' ')} && flui env rebuild close`
      : 'flui env rebuild close';
  },
};

export const REBUILD_STEPS: readonly RebuildStep[] = REBUILD_STEP_DEFS.map(
  (def) => ({ ...def, command: COMMANDS[def.id] }),
);

export interface StepView {
  step: RebuildStep;
  done: boolean;
  at?: string;
  facts?: Record<string, string>;
}

/** Every step with whether it is done; a later step done implies nothing about earlier ones. */
export function stepViews(record: RebuildRecord): StepView[] {
  return REBUILD_STEPS.map((step) => {
    const noted = record.steps[step.id];
    return { step, done: !!noted, at: noted?.at, facts: noted?.facts };
  });
}

export function nextStep(record: RebuildRecord): RebuildStep | null {
  return REBUILD_STEPS.find((s) => !record.steps[s.id]) ?? null;
}

/**
 * A mismatch a person must know before going on: the new installation was
 * created with a key other than the one the backup was sealed with.
 */
export function rebuildWarnings(record: RebuildRecord): string[] {
  const opened = fact(record, 'open', 'fingerprint');
  const created = fact(record, 'create', 'fingerprint');
  if (opened && created && opened !== created) {
    return [
      `The new installation runs with key ${created}, the backup needs ${opened}: apply would refuse it. Create it again with the key of the backup.`,
    ];
  }
  return [];
}
