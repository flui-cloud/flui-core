import { ApiError } from '../api-client';
import { SeveralAppsError } from '../app-by-name';
import { ConfigStorage } from '../config-storage';
import {
  FoundLink,
  LinkEnvironment,
  ProfileSource,
  findLink,
  localProfiles,
  normaliseInstallation,
  resolveProfile,
  withoutTrailing,
} from './link-file';
import {
  AppPlace,
  Connect,
  ReadKey,
  connectInstallation,
  locateApp,
  readProfileKey,
} from './installation';
import {
  EnvironmentStatus,
  McpTarget,
  ProxySource,
  TargetError,
} from './mcp-types';

export interface LocalSourceDeps {
  profiles?: ProfileSource;
  readKey?: ReadKey;
  find?: (cwd: string) => FoundLink | null;
  connect?: Connect;
}

function environmentStatus(
  name: string,
  entry: LinkEnvironment,
  isDefault: boolean,
  profiles: ProfileSource,
): EnvironmentStatus {
  const base = {
    name,
    installation: normaliseInstallation(entry.installation),
    app: entry.app,
    isDefault,
  };
  const resolved = resolveProfile(name, entry, profiles);
  if (resolved.status === 'unresolved') {
    return {
      ...base,
      profile: null,
      ready: false,
      problem: resolved.problem,
      fix: resolved.fix,
    };
  }
  if (!profiles.hasKey(resolved.profile)) {
    return {
      ...base,
      profile: resolved.profile,
      ready: false,
      problem: `Profile "${resolved.profile}" holds no API key.`,
      fix: `flui auth login --profile ${resolved.profile}`,
    };
  }
  return { ...base, profile: resolved.profile, ready: true };
}

export function localProxySource(
  cwd: string,
  deps: LocalSourceDeps = {},
): ProxySource {
  const profiles = deps.profiles ?? localProfiles;
  const readKey = deps.readKey ?? readProfileKey;
  const find = deps.find ?? findLink;
  const connect = deps.connect ?? connectInstallation;

  const keyFor = async (profile: string): Promise<string> => {
    const read = await readKey(profile);
    if (read.ok === false) throw new TargetError(read.problem, read.fix);
    return read.key;
  };

  const target = async (environment: string | null): Promise<McpTarget> => {
    if (environment === null) {
      const storage = new ConfigStorage();
      const apiUrl = storage.getApiUrl();
      if (!apiUrl) {
        throw new TargetError(
          `Profile "${storage.profile}" names no Flui installation.`,
          'flui config set api-url https://<installation>/api/v1 && flui auth login',
        );
      }
      return {
        apiUrl: withoutTrailing(apiUrl, '/'),
        apiKey: await keyFor(storage.profile),
        profile: storage.profile,
        environment: null,
      };
    }
    const entry = find(cwd)?.link.environments[environment];
    if (!entry) {
      throw new TargetError(
        `This repository links no environment "${environment}".`,
        'flui link',
      );
    }
    const resolved = resolveProfile(environment, entry, profiles);
    if (resolved.status === 'unresolved') {
      throw new TargetError(resolved.problem, resolved.fix);
    }
    return {
      apiUrl: withoutTrailing(resolved.apiUrl, '/'),
      apiKey: await keyFor(resolved.profile),
      profile: resolved.profile,
      environment,
    };
  };

  const locate = async (environment: string): Promise<AppPlace> => {
    const where = await target(environment);
    const entry = find(cwd)?.link.environments[environment];
    if (!entry) {
      throw new TargetError(
        `This repository links no environment "${environment}".`,
        'flui link',
      );
    }
    let place: Awaited<ReturnType<typeof locateApp>>;
    try {
      place = await locateApp(
        connect(where.apiUrl, where.apiKey),
        entry.app,
        entry.cluster,
      );
    } catch (error) {
      if (error instanceof SeveralAppsError) {
        throw new TargetError(error.message, 'flui link');
      }
      const status = error instanceof ApiError ? error.statusCode : undefined;
      if (status === 401 || status === 403) {
        throw new TargetError(
          `${where.apiUrl} refused the key of profile "${where.profile}" (HTTP ${status}).`,
          `flui auth login --profile ${where.profile}`,
        );
      }
      throw new TargetError(
        `${where.apiUrl} did not answer: ${(error as Error)?.message ?? error}.`,
        'flui link --check',
      );
    }
    if ('missing' in place) {
      throw new TargetError(
        place.missing === 'cluster'
          ? `Cluster "${entry.cluster}" of environment "${environment}" is not on ${where.apiUrl}.`
          : `No application "${entry.app}" is visible to profile "${where.profile}".`,
        `flui app list --env ${environment}, then flui link again`,
      );
    }
    return place;
  };

  return {
    environments() {
      const found = find(cwd);
      if (!found) return null;
      const { link } = found;
      return {
        file: found.file,
        default: link.default,
        list: Object.entries(link.environments).map(([name, entry]) =>
          environmentStatus(name, entry, name === link.default, profiles),
        ),
      };
    },
    unlinked() {
      const storage = new ConfigStorage();
      return { profile: storage.profile, apiUrl: storage.getApiUrl() };
    },
    target,
    locate,
  };
}
