import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { FileOutcome } from './repo-files';
import {
  ENV_NAME,
  FoundLink,
  LinkEnvironment,
  RepoLink,
  findLink,
  normaliseInstallation,
  repoRoot,
  sameInstallation,
  validateLink,
} from './link-file';

export interface DeployedApp {
  manifest: string;
  apiUrl: string;
  profile: string;
  app: string;
  cluster?: string;
}

export interface DeployLinkIo {
  interactive: boolean;
  askName(suggested: string | null, taken: string[]): Promise<string>;
  askAgents(): Promise<boolean>;
  writeLink(root: string, link: RepoLink, local: boolean): FileOutcome[];
  prepareAgents(
    root: string,
    link: RepoLink,
    local: boolean,
  ): Promise<{ outcomes: FileOutcome[]; problem?: string }>;
}

export type AgentsState = 'prepared' | 'refreshed' | 'declined' | 'not-asked';

export type DeployLinkResult =
  | { status: 'skipped'; hint?: string }
  | { status: 'current'; environment: string }
  | {
      status: 'linked';
      root: string;
      environment: string;
      change: 'created' | 'added' | 'updated';
      entry: LinkEnvironment;
      local: boolean;
      agents: AgentsState;
      outcomes: FileOutcome[];
      problem?: string;
    };

export function suggestEnvironmentName(
  link: RepoLink | null,
  profile: string,
): string | null {
  if (!link) return 'production';
  const taken = Object.keys(link.environments);
  for (const candidate of [profile, 'staging']) {
    if (
      candidate !== 'default' &&
      ENV_NAME.test(candidate) &&
      !taken.includes(candidate)
    ) {
      return candidate;
    }
  }
  return null;
}

function ownLink(root: string): FoundLink | null {
  const found = findLink(root);
  return found && resolve(found.root) === resolve(root) ? found : null;
}

interface Placement {
  environment: string;
  change: 'created' | 'added' | 'updated';
  link: RepoLink;
}

function withEnvironment(
  existing: RepoLink | null,
  name: string,
  entry: LinkEnvironment,
): RepoLink {
  return existing
    ? { ...existing, environments: { ...existing.environments, [name]: entry } }
    : { version: 1, default: name, environments: { [name]: entry } };
}

async function placeEnvironment(
  existing: RepoLink | null,
  entry: LinkEnvironment,
  profile: string,
  io: DeployLinkIo,
  manual: string,
): Promise<Placement | DeployLinkResult> {
  const match = Object.entries(existing?.environments ?? {}).find(([, e]) =>
    sameInstallation(e.installation, entry.installation),
  );
  if (existing && match) {
    const [name, previous] = match;
    const next: LinkEnvironment = { ...previous, ...entry };
    if (previous.app === next.app && previous.cluster === next.cluster) {
      return { status: 'current', environment: name };
    }
    return {
      environment: name,
      change: 'updated',
      link: withEnvironment(existing, name, next),
    };
  }
  const taken = Object.keys(existing?.environments ?? {});
  const suggested = suggestEnvironmentName(existing, profile);
  const name = io.interactive
    ? (await io.askName(suggested, taken)).trim()
    : suggested;
  if (!name || !ENV_NAME.test(name) || taken.includes(name)) {
    return {
      status: 'skipped',
      hint: `This installation is not in the repository's link yet. Name its environment with: ${manual}`,
    };
  }
  return {
    environment: name,
    change: existing ? 'added' : 'created',
    link: withEnvironment(existing, name, entry),
  };
}

async function settleAgents(
  link: RepoLink,
  io: DeployLinkIo,
): Promise<{ link: RepoLink; agents: AgentsState }> {
  if (link.agents === undefined && io.interactive) {
    const yes = await io.askAgents();
    return {
      link: { ...link, agents: yes },
      agents: yes ? 'prepared' : 'declined',
    };
  }
  if (link.agents) return { link, agents: 'refreshed' };
  return { link, agents: link.agents === false ? 'declined' : 'not-asked' };
}

/**
 * Records, after a deploy the installation accepted, which installation and
 * application this repository's environment uses. The link stays on this
 * machine unless the repository already shares one; the agent files are
 * written only once someone has said yes to them.
 */
export async function linkAfterDeploy(
  app: DeployedApp,
  io: DeployLinkIo,
): Promise<DeployLinkResult> {
  const dir = dirname(resolve(app.manifest));
  const root = repoRoot(dir);
  if (!existsSync(join(root, '.git'))) return { status: 'skipped' };
  const installation = normaliseInstallation(app.apiUrl);
  const manual = `flui link --env <name>=${installation}:${app.app}`;
  if (resolve(root) !== dir) {
    return {
      status: 'skipped',
      hint: `This manifest is below the repository root, so the link was not recorded. To let coding agents use Flui for it: ${manual}`,
    };
  }

  let found: FoundLink | null;
  try {
    found = ownLink(root);
  } catch (error) {
    return {
      status: 'skipped',
      hint: `${(error as Error).message}. Run flui link --check.`,
    };
  }
  const entry: LinkEnvironment = {
    installation,
    app: app.app,
    ...(app.cluster ? { cluster: app.cluster } : {}),
  };
  const placed = await placeEnvironment(
    found?.link ?? null,
    entry,
    app.profile,
    io,
    manual,
  );
  if ('status' in placed) return placed;

  const { link, agents } = await settleAgents(placed.link, io);
  const local = found?.local ?? true;
  const valid = validateLink(link);
  const written: { outcomes: FileOutcome[]; problem?: string } = valid.agents
    ? await io.prepareAgents(root, valid, local)
    : { outcomes: io.writeLink(root, valid, local) };
  return {
    status: 'linked',
    root,
    environment: placed.environment,
    change: placed.change,
    entry,
    local,
    agents,
    ...written,
  };
}

export function deployLinkLines(result: DeployLinkResult): string[] {
  if (result.status === 'skipped') return result.hint ? [result.hint] : [];
  if (result.status === 'current') return [];
  const where = result.local
    ? '.flui/link.local.json, kept out of git'
    : '.flui/link.json';
  const { installation, app, cluster } = result.entry;
  const onCluster = cluster ? ` · cluster ${cluster}` : '';
  const target = `${installation} · app ${app}${onCluster}`;
  const head = {
    created: `Linked this repository to Flui: ${result.environment} → ${target} (${where})`,
    added: `Added ${result.environment} to this repository's link: ${target}`,
    updated: `Updated ${result.environment} in this repository's link: ${target}`,
  }[result.change];
  const lines = [head];
  if (result.agents === 'not-asked') {
    lines.push(
      'Run flui link to let coding agents in this repository use Flui.',
    );
  }
  if (result.problem) {
    lines.push(`The Flui skill was not written: ${result.problem}`);
  }
  return lines;
}
