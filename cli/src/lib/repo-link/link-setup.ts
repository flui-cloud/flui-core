import { join } from 'node:path';
import { AgentId, removeMcpConfigs, writeMcpConfigs } from './agent-files';
import { removeSkills, writeSkills } from './agent-skills';
import { removeAgentsFiles, writeAgentsFiles } from './agents-md';
import {
  FileOutcome,
  ignoreLocalLink,
  readText,
  removeLinkFiles,
  settle,
} from './repo-files';
import {
  LINK_DIR,
  LINK_FILE,
  LOCAL_LINK_FILE,
  LinkEnvironment,
  LinkFileError,
  RepoLink,
  linkPath,
  normaliseInstallation,
  sameInstallation,
  serialiseLink,
  validateLink,
} from './link-file';
import { CheckDeps, CheckStep, Reached, reachEnvironment } from './link-check';
import { findApp } from './installation';

export interface EnvFlag {
  name: string;
  installation: string;
  app?: string;
}

export function parseEnvFlag(value: string): EnvFlag {
  const eq = value.indexOf('=');
  if (eq <= 0) {
    throw new LinkFileError(`--env takes name=url[:app], not "${value}"`);
  }
  const name = value.slice(0, eq).trim();
  const rest = value.slice(eq + 1).trim();
  let url = rest;
  let app: string | undefined;
  const colon = rest.lastIndexOf(':');
  if (colon > 0) {
    const tail = rest.slice(colon + 1);
    if (
      tail &&
      !tail.startsWith('//') &&
      !tail.includes('/') &&
      !/^\d+$/.test(tail)
    ) {
      url = rest.slice(0, colon);
      app = tail;
    }
  }
  return { name, installation: normaliseInstallation(url), app };
}

export function parseProfileFlag(value: string): {
  environment: string;
  profile: string;
} {
  const [environment, profile, ...extra] = value
    .split('=')
    .map((part) => part.trim());
  if (!environment || !profile || extra.length) {
    throw new LinkFileError(
      `--profile takes environment=profile, not "${value}"`,
    );
  }
  return { environment, profile };
}

function linkedEnvironment(
  env: EnvFlag,
  previous: LinkEnvironment | undefined,
): LinkEnvironment {
  const app = env.app ?? previous?.app;
  if (!app) {
    throw new LinkFileError(
      `--env ${env.name} names no application: --env ${env.name}=${env.installation}:<app>`,
    );
  }
  const kept =
    previous && sameInstallation(previous.installation, env.installation)
      ? previous
      : undefined;
  return {
    installation: env.installation,
    app,
    ...(kept?.profile ? { profile: kept.profile } : {}),
    ...(kept?.cluster && kept.app === app ? { cluster: kept.cluster } : {}),
  };
}

export function buildLink(
  existing: RepoLink | null,
  envs: EnvFlag[],
  pins: Array<{ environment: string; profile: string }>,
  defaultEnv?: string,
): RepoLink {
  const environments: Record<string, LinkEnvironment> = {};
  for (const [name, entry] of Object.entries(existing?.environments ?? {})) {
    environments[name] = { ...entry };
  }
  for (const env of envs) {
    environments[env.name] = linkedEnvironment(env, environments[env.name]);
  }
  for (const pin of pins) {
    if (!environments[pin.environment]) {
      throw new LinkFileError(
        `--profile names "${pin.environment}", which is not a linked environment (${Object.keys(environments).join(', ') || 'none yet'})`,
      );
    }
    environments[pin.environment].profile = pin.profile;
  }
  const chosen = defaultEnv ?? existing?.default ?? envs[0]?.name;
  return validateLink({
    version: 1,
    default: chosen,
    environments,
    ...(existing?.agents === undefined ? {} : { agents: existing.agents }),
  });
}

export interface Reach {
  steps: CheckStep[];
  reached: Reached | null;
}

export async function reachAll(
  link: RepoLink,
  deps: CheckDeps,
): Promise<Map<string, Reach>> {
  const all = new Map<string, Reach>();
  for (const [name, entry] of Object.entries(link.environments)) {
    const steps: CheckStep[] = [];
    all.set(name, {
      steps,
      reached: await reachEnvironment(name, entry, deps, steps),
    });
  }
  return all;
}

export async function recordClusters(
  link: RepoLink,
  reach: Map<string, Reach>,
): Promise<string[]> {
  const notes: string[] = [];
  for (const [name, entry] of Object.entries(link.environments)) {
    const reached = reach.get(name)?.reached;
    if (!reached) continue;
    try {
      const location = await findApp(reached.api, entry.app);
      if (!location.clusters.length) {
        notes.push(
          `${name}: no application "${entry.app}" is visible to profile "${reached.profile}"`,
        );
      } else if (location.clusterCount > 1 && location.clusters.length === 1) {
        entry.cluster = location.clusters[0];
      }
    } catch (error) {
      notes.push(
        `${name}: the applications could not be listed (${(error as Error)?.message ?? error})`,
      );
    }
  }
  return notes;
}

export type SkillFetch =
  | { ok: true; content: string }
  | { ok: false; problem: string; fix?: string };

export async function fetchSkill(
  link: RepoLink,
  reach: Map<string, Reach>,
): Promise<SkillFetch> {
  const entry = reach.get(link.default);
  if (!entry?.reached) {
    const failed = entry?.steps.find((s) => !s.ok);
    return {
      ok: false,
      problem: `the skill comes from the ${link.default} installation, which this machine cannot reach: ${failed?.detail ?? 'unknown reason'}`,
      fix: failed?.fix,
    };
  }
  try {
    const skill = await entry.reached.api.agentSkill();
    if (typeof skill?.content !== 'string' || !skill.content.trim()) {
      return { ok: false, problem: 'the installation answered with no skill' };
    }
    return { ok: true, content: skill.content };
  } catch (error) {
    return {
      ok: false,
      problem: `the skill could not be fetched: ${(error as Error)?.message ?? error}`,
    };
  }
}

export interface ApplyOptions {
  local: boolean;
  agents: AgentId[];
  skill: string | null;
}

export function writeLinkFile(
  root: string,
  link: RepoLink,
  local: boolean,
): FileOutcome[] {
  const file = linkPath(root, local);
  const outcomes = [settle(file, readText(file), serialiseLink(link), root)];
  if (local) outcomes.push(ignoreLocalLink(root));
  else outcomes.push(...removeLinkFiles(root, [linkPath(root, true)]));
  return outcomes;
}

export function applyLink(
  root: string,
  link: RepoLink,
  options: ApplyOptions,
): FileOutcome[] {
  const outcomes = writeLinkFile(root, link, options.local);
  outcomes.push(...writeAgentsFiles(root, link, options.local));
  if (options.skill)
    outcomes.push(...writeSkills(root, options.skill, options.local));
  outcomes.push(...writeMcpConfigs(root, options.agents));
  return outcomes;
}

export function unlinkRepo(root: string): FileOutcome[] {
  return [
    ...removeAgentsFiles(root),
    ...removeSkills(root),
    ...removeMcpConfigs(root),
    ...removeLinkFiles(root, [
      join(root, LINK_DIR, LOCAL_LINK_FILE),
      join(root, LINK_DIR, LINK_FILE),
    ]),
  ];
}
