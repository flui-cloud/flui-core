import { execFileSync } from 'node:child_process';
import type { ApiClient } from './api-client';
import { ProjectClient } from './project-client';
import { StackClient } from './stack-client';
import type { CopyVersion } from './stack-copy-client';
import { versionOf } from './stack-copy-input';
import { versionWords } from './stack-copy-view';
import { findInstance, openProject, tellHowItEnds } from './stack-instances';

/** What only a permanent application takes: an instance keeps what it was copied with. */
const NOT_THERE = [
  'cluster',
  'repo',
  'domain',
  'name',
  'exposure',
  'env',
  'env-file',
  'secret',
  'no-build',
  'skip-endpoint',
  'no-tls',
  'cert-challenge',
  'cert-provider',
  'hostname',
  'allow-master',
];

export interface InstanceDeployFlags {
  instance: string;
  component?: string;
  project?: string;
  branch?: string;
  image?: string;
  detach?: boolean;
  'no-wait'?: boolean;
  [flag: string]: unknown;
}

function commitOf(directory: string): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
  } catch {
    throw new Error(
      'This is not a git repository with a commit, so say which version to deploy with --branch or --image.',
    );
  }
}

/** The version a deploy means: the image or branch named, or the commit checked out. */
export function versionToDeploy(
  component: string,
  { image, branch }: Pick<InstanceDeployFlags, 'image' | 'branch'>,
  directory: string,
): CopyVersion {
  if (image) return versionOf(`${component}=image:${image}`);
  if (branch) return versionOf(`${component}=branch:${branch}`);
  return versionOf(`${component}=commit:${commitOf(directory)}`);
}

/**
 * `flui deploy --instance`: the same as updating one component of the instance.
 * A deploy that does not name an instance never reaches one.
 */
export async function deployToInstance(
  api: ApiClient,
  flags: InstanceDeployFlags,
  manifest: { name?: string; directory: string },
  log: (line: string) => void,
): Promise<boolean> {
  const refused = NOT_THERE.filter((flag) => {
    const given = flags[flag];
    return Array.isArray(given) ? given.length > 0 : !!given;
  });
  if (refused.length) {
    throw new Error(
      `A temporary instance keeps the configuration it was copied with: ${refused.map((f) => `--${f}`).join(', ')} cannot be used with --instance.`,
    );
  }
  const opened = await openProject(
    flags.project,
    new StackClient(api, new ProjectClient(api)),
  );
  const { copies, project } = opened;
  const { id, name } = await findInstance(opened, flags.instance);
  const { components } = await copies.get(project.id, id);
  const component = flags.component ?? manifest.name;
  if (!flags.component && !components.some((c) => c.name === component)) {
    throw new Error(
      `${name} has no component called "${component ?? ''}". Say which one this is with --component: ${components.map((c) => c.name).join(', ')}`,
    );
  }
  const version = versionToDeploy(component, flags, manifest.directory);
  log(`\n   ${name}: ${component} is brought to ${versionWords(version)}.`);
  log(
    '   Only its version changes. What flui.yaml says now is not applied: the instance keeps the configuration it was copied with.',
  );
  await copies.change(project.id, id, { versions: [version] });
  return tellHowItEnds(
    opened,
    id,
    { json: false, wait: !flags.detach && !flags['no-wait'] },
    log,
  );
}
