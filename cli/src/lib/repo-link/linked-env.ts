import { Flags } from '@oclif/core';
import { openProfileKey } from '../vault/open-profile-key';
import {
  FoundLink,
  ProfileSource,
  findLink,
  localProfiles,
  resolveProfile,
} from './link-file';

export const envFlag = Flags.string({
  description:
    "Environment from this repository's .flui/link.json: picks its profile, application and cluster (default: the link's default environment)",
});

export interface LinkedTarget {
  app?: string;
  cluster?: string;
  environment?: string;
  profile?: string;
}

export interface LinkedDeps {
  cwd?: string;
  find?: (cwd: string) => FoundLink | null;
  profiles?: ProfileSource;
  openKey?: (profile: string) => Promise<void>;
  env?: NodeJS.ProcessEnv;
}

/**
 * An explicit FLUI_PROFILE outranks the link's default, but not an explicit
 * --env: the narrower instruction wins.
 */
export async function useLinkedEnvironment(
  input: { env?: string; app?: string; cluster?: string },
  deps: LinkedDeps = {},
): Promise<LinkedTarget> {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const found = (deps.find ?? findLink)(cwd);
  const today = { app: input.app, cluster: input.cluster };

  let environment = input.env;
  if (!environment) {
    if (!found || env.FLUI_PROFILE) return today;
    environment = found.link.default;
  } else if (!found) {
    throw new Error(
      `--env needs a linked repository, and no .flui/link.local.json or .flui/link.json was found from ${cwd} upward. Deploy from here with \`flui deploy\`, or run \`flui link\`.`,
    );
  }

  const entry = found.link.environments[environment];
  if (!entry) {
    throw new Error(
      `Environment "${environment}" is not in ${found.file}. Linked: ${Object.keys(found.link.environments).join(', ')}.`,
    );
  }
  const resolved = resolveProfile(
    environment,
    entry,
    deps.profiles ?? localProfiles,
  );
  if (resolved.status === 'unresolved') {
    throw new Error(`${resolved.problem}\n  Fix: ${resolved.fix}`);
  }
  env.FLUI_PROFILE = resolved.profile;
  await (deps.openKey ?? openProfileKey)(resolved.profile);
  return {
    app: input.app ?? entry.app,
    cluster: input.cluster ?? entry.cluster,
    environment,
    profile: resolved.profile,
  };
}

export async function linkedAppTarget(
  input: { env?: string; app?: string; cluster?: string },
  deps: LinkedDeps = {},
): Promise<LinkedTarget & { app: string }> {
  const target = await useLinkedEnvironment(input, deps);
  if (!target.app) {
    throw new Error(
      'Name an application, or link this repository with `flui link` so its application is known.',
    );
  }
  return { ...target, app: target.app };
}
