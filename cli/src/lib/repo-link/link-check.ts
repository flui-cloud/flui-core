import { ApiError } from '../api-client';
import {
  LinkEnvironment,
  ProfileSource,
  RepoLink,
  normaliseInstallation,
  resolveProfile,
  withoutTrailing,
} from './link-file';
import { Connect, InstallationApi, ReadKey, findApp } from './installation';
import { messageOf } from './mcp-types';

export interface CheckStep {
  label: string;
  ok: boolean;
  detail?: string;
  fix?: string;
}

export interface EnvironmentCheck {
  environment: string;
  installation: string;
  app: string;
  isDefault: boolean;
  ok: boolean;
  steps: CheckStep[];
}

export interface CheckDeps {
  profiles: ProfileSource;
  readKey: ReadKey;
  connect: Connect;
}

export interface Reached {
  profile: string;
  api: InstallationApi;
}

function relink(
  environment: string,
  entry: LinkEnvironment,
  app = '<app>',
): string {
  return `flui link --env ${environment}=${normaliseInstallation(entry.installation)}:${app}`;
}

function refusal(
  error: unknown,
  apiUrl: string,
  profile: string,
  environment: string,
  entry: LinkEnvironment,
): CheckStep {
  const status = error instanceof ApiError ? error.statusCode : undefined;
  if (status === 401 || status === 403) {
    return {
      label: 'key accepted',
      ok: false,
      detail: `${apiUrl} refused the key of profile "${profile}" (HTTP ${status})`,
      fix: `flui auth login --profile ${profile}`,
    };
  }
  return {
    label: 'key accepted',
    ok: false,
    detail: `${apiUrl} did not answer: ${messageOf(error, 'no reply')}`,
    fix: `check the address, then ${relink(environment, entry, entry.app)}`,
  };
}

export async function reachEnvironment(
  environment: string,
  entry: LinkEnvironment,
  deps: CheckDeps,
  steps: CheckStep[] = [],
): Promise<Reached | null> {
  const resolved = resolveProfile(environment, entry, deps.profiles);
  if (resolved.status === 'unresolved') {
    steps.push({
      label: 'profile found',
      ok: false,
      detail: resolved.problem,
      fix: resolved.fix,
    });
    return null;
  }
  const others = resolved.alternatives.length
    ? ` (also pointing there: ${resolved.alternatives.join(', ')}; pin one with flui link --profile ${environment}=<name>)`
    : '';
  steps.push({
    label: 'profile found',
    ok: true,
    detail: `${resolved.profile}${resolved.pinned ? ' (pinned)' : ''}${others}`,
  });

  const key = await deps.readKey(resolved.profile);
  if (key.ok === false) {
    steps.push({
      label: 'key accepted',
      ok: false,
      detail: key.problem,
      fix: key.fix,
    });
    return null;
  }
  const api = deps.connect(withoutTrailing(resolved.apiUrl, '/'), key.key);
  try {
    await api.me();
  } catch (error) {
    steps.push(
      refusal(error, resolved.apiUrl, resolved.profile, environment, entry),
    );
    return null;
  }
  steps.push({ label: 'key accepted', ok: true });
  return { profile: resolved.profile, api };
}

export async function checkEnvironment(
  environment: string,
  entry: LinkEnvironment,
  isDefault: boolean,
  deps: CheckDeps,
): Promise<EnvironmentCheck> {
  const steps: CheckStep[] = [{ label: 'link valid', ok: true }];
  const result = {
    environment,
    installation: normaliseInstallation(entry.installation),
    app: entry.app,
    isDefault,
    steps,
  };
  const reached = await reachEnvironment(environment, entry, deps, steps);
  if (!reached) return { ...result, ok: false };

  try {
    const location = await findApp(reached.api, entry.app);
    if (!location.clusters.length) {
      steps.push({
        label: 'app exists',
        ok: false,
        detail: `no application "${entry.app}" is visible to profile "${reached.profile}"`,
        fix: `flui app list --env ${environment}, then ${relink(environment, entry)}`,
      });
      return { ...result, ok: false };
    }
    const where =
      location.clusterCount > 1
        ? ` on cluster ${location.clusters.join(', ')}`
        : '';
    const pin =
      location.clusterCount > 1 &&
      !entry.cluster &&
      location.clusters.length === 1
        ? '; run flui link again to record its cluster'
        : '';
    steps.push({
      label: 'app exists',
      ok: true,
      detail: `${entry.app}${where}${pin}`,
    });
  } catch (error) {
    steps.push({
      label: 'app exists',
      ok: false,
      detail: `the applications could not be listed: ${(error as Error)?.message ?? error}`,
      fix: `flui app list --env ${environment}`,
    });
    return { ...result, ok: false };
  }
  return { ...result, ok: true };
}

export async function checkLink(
  link: RepoLink,
  deps: CheckDeps,
): Promise<EnvironmentCheck[]> {
  const checks: EnvironmentCheck[] = [];
  for (const [name, entry] of Object.entries(link.environments)) {
    checks.push(
      await checkEnvironment(name, entry, name === link.default, deps),
    );
  }
  return checks;
}
