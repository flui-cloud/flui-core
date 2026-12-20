import type { RebuildRecord, RebuildStepId } from './rebuild-record';

export type StepActor = 'flui' | 'you';

export interface RebuildStep {
  id: RebuildStepId;
  title: string;
  /** Who acts: Flui, or a person (passphrase, purchase, browser, decision). */
  who: StepActor;
  irreversible: boolean;
  /** The exact command for this step, filled from what earlier steps recorded. */
  command: (record: RebuildRecord) => string;
}

const fact = (r: RebuildRecord, step: RebuildStepId, key: string) =>
  r.steps[step]?.facts?.[key];

const OPEN_DIR = './flui-rebuild';

export const REBUILD_STEPS: readonly RebuildStep[] = [
  {
    id: 'find',
    title: 'Find the platform backup in its bucket and download it',
    who: 'flui',
    irreversible: false,
    command: () =>
      'flui backup platform download --bucket <bucket> --endpoint <endpoint>',
  },
  {
    id: 'open',
    title: 'Open it with your platform key',
    who: 'you',
    irreversible: false,
    command: (r) =>
      `flui backup platform restore --bundle ${fact(r, 'find', 'bundle') ?? '<keybundle.age>'} --dump ${fact(r, 'find', 'dump') ?? '<flui-pg.dump.gz.enc>'} --out ${OPEN_DIR}`,
  },
  {
    id: 'create',
    title:
      'Create the new installation with the encryption key of the lost one',
    who: 'you',
    irreversible: true,
    command: (r) => {
      const dir = fact(r, 'open', 'dir') ?? OPEN_DIR;
      return `flui context create <new-profile> && flui context use <new-profile> && FLUI_RESTORE_ENCRYPTION_KEY=$(sed -n 's/^FLUI_RESTORE_ENCRYPTION_KEY=//p' ${dir}/install-keys.env) flui env create`;
    },
  },
  {
    id: 'apply',
    title: 'Turn the new installation into the lost one',
    who: 'flui',
    irreversible: true,
    command: (r) =>
      `flui backup platform apply --from ${fact(r, 'open', 'dir') ?? OPEN_DIR}`,
  },
  {
    id: 'login',
    title: "Sign in as the lost installation's administrator",
    who: 'you',
    irreversible: false,
    command: () => 'flui auth login',
  },
  {
    id: 'zones',
    title: 'Give the new control cluster the domains the lost one served',
    who: 'flui',
    irreversible: true,
    command: (r) =>
      `flui dns zone list, then flui dns zone assign <zone> --cluster ${fact(r, 'create', 'clusterId') ?? '<new-control-cluster>'}`,
  },
  {
    id: 'plan',
    title: 'See what bringing the applications back will do',
    who: 'flui',
    irreversible: false,
    command: () => 'flui cluster rebuild-control --plan',
  },
  {
    id: 'rebuild',
    title: 'Bring back the applications of the lost control cluster',
    who: 'flui',
    irreversible: true,
    command: () =>
      'flui cluster rebuild-control (add --force if the plan says there is not enough room)',
  },
  {
    id: 'verify',
    title: 'Check that the applications run and answer',
    who: 'flui',
    irreversible: false,
    command: (r) =>
      `flui app list --cluster ${fact(r, 'open', 'installation') ?? '<lost-control-cluster>'}`,
  },
  {
    id: 'close',
    title:
      'Delete the opened backup folder, clean up what is left of the lost installation, close the record',
    who: 'you',
    irreversible: true,
    command: (r) =>
      `rm -rf ${fact(r, 'open', 'dir') ?? OPEN_DIR} && flui env rebuild close`,
  },
];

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
      `The new installation runs with key ${created}, the backup needs ${opened}: apply would refuse it. Create it again with the key from install-keys.env.`,
    ];
  }
  return [];
}
