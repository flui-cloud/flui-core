import { Flags } from '@oclif/core';
import { resolveClusterRef } from './resolve-cluster';
import { hoursOf } from './stack-copy-input';
import type { Previews, PreviewsInput } from './stack-preview-client';

export const SWITCHES = [
  'create',
  'update',
  'remove',
  'recreate',
  'comment',
] as const;

/** What is not said stays as it is. */
export const previewFlags = {
  create: Flags.boolean({
    allowNo: true,
    description: 'Make an instance when a pull request is opened',
  }),
  update: Flags.boolean({
    allowNo: true,
    description: 'Bring the instance to every new commit',
  }),
  remove: Flags.boolean({
    allowNo: true,
    description:
      'Remove the instance, with its data, when the pull request is closed or merged',
  }),
  recreate: Flags.boolean({
    allowNo: true,
    description: 'Make it again when the pull request is reopened',
  }),
  comment: Flags.boolean({
    allowNo: true,
    description:
      'Keep one comment on each pull request with its state and addresses. Whoever can read the repository can read it',
  }),
  off: Flags.boolean({
    description: 'Switch everything off. The instances there are stay',
    exclusive: [...SWITCHES],
  }),
  for: Flags.string({
    description: 'How long each instance lasts, in hours or days: 24h, 3d',
  }),
  'remove-after': Flags.string({
    description:
      'With --remove: how long after the pull request is closed the instance is still there, in hours or days: 24h, 3d, or 0 for removing at once. At once when never set. It never makes one last longer',
  }),
  'last-backup': Flags.boolean({
    allowNo: true,
    description:
      'Back up the PostgreSQL and MariaDB databases of an instance before Flui removes it by itself, where those of the original ones go. Kept 30 days. An instance that cannot be backed up stays until somebody looks at it. Off when never set',
  }),
  cluster: Flags.string({
    description: 'Cluster the instances run on, by name or id',
  }),
  reset: Flags.string({
    multiple: true,
    options: ['for', 'remove-after', 'cluster'],
    description:
      'Go back to the usual life of a temporary instance, to removing at once, or to the cluster of the stack',
  }),
  'on-force-push': Flags.string({
    options: ['keep', 'recreate'],
    description:
      'What becomes of the data in an instance when the history of its pull request is rewritten: it stays, or it is thrown away and made again. Data copied from the original always stays (default: keep)',
  }),
  'set-up': Flags.string({
    multiple: true,
    description:
      'Component to set previews up for: Flui adds a workflow and its secrets to its repository',
  }),
  'take-away': Flags.string({
    multiple: true,
    description:
      'Component whose workflow and secrets are taken out of its repository',
  }),
  via: Flags.string({
    options: ['push', 'pull-request'],
    description:
      'How the workflow gets into the repository: committed to its default branch, or proposed in a pull request for somebody to merge (default: push)',
  }),
};

export interface PreviewFlags {
  create?: boolean;
  update?: boolean;
  remove?: boolean;
  recreate?: boolean;
  comment?: boolean;
  off?: boolean;
  for?: string;
  'remove-after'?: string;
  'last-backup'?: boolean;
  cluster?: string;
  reset?: string[];
  'on-force-push'?: string;
  'set-up'?: string[];
  'take-away'?: string[];
  via?: string;
}

const waitOf = (text: string): number =>
  /^0[hd]?$/.test(text.trim()) ? 0 : hoursOf(text, '--remove-after');

function resetIn(flags: PreviewFlags): Set<string> {
  const reset = new Set(flags.reset);
  for (const name of ['for', 'remove-after', 'cluster'] as const) {
    if (flags[name] && reset.has(name)) {
      throw new Error(`Give --${name} or --reset ${name}, not both.`);
    }
  }
  return reset;
}

const switchesOf = (now: Previews, flags: PreviewFlags) =>
  Object.fromEntries(
    SWITCHES.map((name) => [
      name,
      flags.off ? false : (flags[name] ?? now[name]),
    ]),
  );

/** Saving replaces every setting, so what was set before is sent again. */
export async function nextPreviews(
  now: Previews,
  flags: PreviewFlags,
): Promise<PreviewsInput> {
  const reset = resetIn(flags);
  const kept = <T>(name: string, value: T): T | null =>
    reset.has(name) ? null : value;
  const hours = flags.for
    ? hoursOf(flags.for, '--for')
    : kept('for', now.hours);
  const remove = flags.off ? false : (flags.remove ?? now.remove);
  if (flags['remove-after'] && !remove) {
    throw new Error(
      '--remove-after says when --remove does it, and removing is off. Add --remove.',
    );
  }
  const removeAfterHours = flags['remove-after']
    ? waitOf(flags['remove-after'])
    : kept('remove-after', now.removeAfterHours);
  const clusterId = flags.cluster
    ? (await resolveClusterRef(flags.cluster)).id
    : kept('cluster', now.clusterId);
  const onForcePush = (flags['on-force-push'] ??
    now.onForcePush) as PreviewsInput['onForcePush'];
  const switches = switchesOf(now, flags);
  const lastBackup = flags['last-backup'];
  if (lastBackup && !Object.values(switches).some(Boolean)) {
    throw new Error(
      '--last-backup is about the instances Flui removes by itself. Turn one of the switches on too.',
    );
  }
  return {
    ...switches,
    ...(lastBackup === undefined ? {} : { lastBackup }),
    ...(hours ? { hours } : {}),
    ...(remove ? { removeAfterHours: removeAfterHours ?? 0 } : {}),
    ...(clusterId ? { clusterId } : {}),
    ...(onForcePush ? { onForcePush } : {}),
    ...(flags['set-up'] ? { setUp: flags['set-up'] } : {}),
    ...(flags['take-away'] ? { takeAway: flags['take-away'] } : {}),
    ...(flags.via ? { delivery: flags.via as PreviewsInput['delivery'] } : {}),
  };
}
