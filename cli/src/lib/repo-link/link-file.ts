import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ProfileManager } from '../profile-manager';

export const LINK_DIR = '.flui';
export const LINK_FILE = 'link.json';
export const LOCAL_LINK_FILE = 'link.local.json';
export const API_SUFFIX = '/api/v1';

export interface LinkEnvironment {
  installation: string;
  app: string;
  profile?: string;
  cluster?: string;
}

export interface RepoLink {
  version: 1;
  default: string;
  environments: Record<string, LinkEnvironment>;
  agents?: boolean;
}

export interface FoundLink {
  root: string;
  file: string;
  local: boolean;
  link: RepoLink;
}

export class LinkFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LinkFileError';
  }
}

export const ENV_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const PROFILE_NAME = /^[A-Za-z0-9_-]+$/;

export function withoutTrailing(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) end -= 1;
  return text.slice(0, end);
}

export function normaliseInstallation(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new LinkFileError(`"${raw}" is not a URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new LinkFileError(`"${raw}" is not an http(s) address`);
  }
  let path = withoutTrailing(url.pathname, '/');
  if (path.toLowerCase().endsWith(API_SUFFIX)) {
    path = withoutTrailing(path.slice(0, -API_SUFFIX.length), '/');
  }
  return `${url.protocol}//${url.host}${path}`;
}

export function apiUrlOf(installation: string): string {
  return `${normaliseInstallation(installation)}${API_SUFFIX}`;
}

export function sameInstallation(a: string, b: string): boolean {
  try {
    return normaliseInstallation(a) === normaliseInstallation(b);
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function optionalString(
  entry: Record<string, unknown>,
  key: string,
  where: string,
): string | undefined {
  const value = entry[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new LinkFileError(`${where}.${key} must be a non-empty string`);
  }
  return value.trim();
}

function validateEnvironment(
  name: string,
  raw: unknown,
  file: string,
): LinkEnvironment {
  const where = `${file}: environments.${name}`;
  if (!ENV_NAME.test(name)) {
    throw new LinkFileError(
      `${where}: an environment name uses letters, digits, "-" and "_"`,
    );
  }
  if (!isRecord(raw)) throw new LinkFileError(`${where} must be an object`);
  const installation = optionalString(raw, 'installation', where);
  const app = optionalString(raw, 'app', where);
  if (!installation)
    throw new LinkFileError(`${where}.installation is missing`);
  if (!app) throw new LinkFileError(`${where}.app is missing`);
  try {
    normaliseInstallation(installation);
  } catch (error) {
    throw new LinkFileError(
      `${where}.installation: ${(error as Error).message}`,
    );
  }
  const profile = optionalString(raw, 'profile', where);
  if (profile && !PROFILE_NAME.test(profile)) {
    throw new LinkFileError(
      `${where}.profile "${profile}" is not a profile name`,
    );
  }
  const cluster = optionalString(raw, 'cluster', where);
  return {
    installation,
    app,
    ...(profile ? { profile } : {}),
    ...(cluster ? { cluster } : {}),
  };
}

export function validateLink(data: unknown, file = LINK_FILE): RepoLink {
  if (!isRecord(data)) throw new LinkFileError(`${file} must hold an object`);
  if (data.version !== 1) {
    throw new LinkFileError(
      `${file} has version ${JSON.stringify(data.version)}; this CLI reads version 1`,
    );
  }
  if (!isRecord(data.environments) || !Object.keys(data.environments).length) {
    throw new LinkFileError(`${file} names no environments`);
  }
  const environments: Record<string, LinkEnvironment> = {};
  for (const [name, raw] of Object.entries(data.environments)) {
    environments[name] = validateEnvironment(name, raw, file);
  }
  if (typeof data.default !== 'string' || !environments[data.default]) {
    throw new LinkFileError(
      `${file}: "default" must name one of the environments (${Object.keys(environments).join(', ')})`,
    );
  }
  if (data.agents !== undefined && typeof data.agents !== 'boolean') {
    throw new LinkFileError(`${file}: "agents" must be true or false`);
  }
  return {
    version: 1,
    default: data.default,
    environments,
    ...(typeof data.agents === 'boolean' ? { agents: data.agents } : {}),
  };
}

export function parseLink(text: string, file = LINK_FILE): RepoLink {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new LinkFileError(
      `${file} is not valid JSON: ${(error as Error).message}`,
    );
  }
  return validateLink(data, file);
}

export function findLink(from: string = process.cwd()): FoundLink | null {
  let dir = resolve(from);
  for (;;) {
    for (const [name, local] of [
      [LOCAL_LINK_FILE, true],
      [LINK_FILE, false],
    ] as const) {
      const file = join(dir, LINK_DIR, name);
      if (existsSync(file)) {
        return {
          root: dir,
          file,
          local,
          link: parseLink(readFileSync(file, 'utf8'), file),
        };
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function repoRoot(from: string = process.cwd()): string {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(from);
    dir = parent;
  }
}

export function linkPath(root: string, local: boolean): string {
  return join(root, LINK_DIR, local ? LOCAL_LINK_FILE : LINK_FILE);
}

export function serialiseLink(link: RepoLink): string {
  return `${JSON.stringify(validateLink(link), null, 2)}\n`;
}

export function writeLink(
  root: string,
  link: RepoLink,
  local: boolean,
): string {
  const file = linkPath(root, local);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, serialiseLink(link));
  return file;
}

export interface ProfileSource {
  list(): string[];
  apiUrlOf(profile: string): string | null;
  hasKey(profile: string): boolean;
  active(): string;
}

function storedProfileConfig(profile: string): Record<string, unknown> | null {
  try {
    const file = join(ProfileManager.getProfileDir(profile), 'config.json');
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** An address and a key given together stand in for the active profile, as they do for every command. */
function givenAddress(): string | null {
  const { FLUI_API_URL: url, FLUI_API_KEY: key } = process.env;
  return url && key ? url : null;
}

export const localProfiles: ProfileSource = {
  list: () => {
    const stored = ProfileManager.listProfiles();
    const active = ProfileManager.getActiveProfile();
    return givenAddress() && !stored.includes(active)
      ? [...stored, active]
      : stored;
  },
  apiUrlOf: (profile) => {
    const given = givenAddress();
    if (given && profile === ProfileManager.getActiveProfile()) return given;
    const url = storedProfileConfig(profile)?.apiUrl;
    return typeof url === 'string' && url ? url : null;
  },
  hasKey: (profile) => {
    if (process.env.FLUI_API_KEY) return true;
    const key = storedProfileConfig(profile)?.apiKey;
    return typeof key === 'string' && !!key;
  },
  active: () => ProfileManager.getActiveProfile(),
};

export type ProfileResolution =
  | {
      status: 'found';
      profile: string;
      apiUrl: string;
      pinned: boolean;
      alternatives: string[];
    }
  | { status: 'unresolved'; problem: string; fix: string };

function suggestedProfileName(environment: string, taken: Set<string>): string {
  if (!taken.has(environment)) return environment;
  for (let n = 1; ; n++) {
    const candidate =
      n === 1 ? `${environment}-flui` : `${environment}-flui-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function createProfileCommand(
  profile: string,
  installation: string,
): string {
  return (
    `flui context create ${profile} && ` +
    `FLUI_PROFILE=${profile} flui config set api-url ${apiUrlOf(installation)} && ` +
    `flui auth login --profile ${profile}`
  );
}

function matchingProfiles(
  installation: string,
  profiles: ProfileSource,
): string[] {
  return profiles.list().filter((name) => {
    const url = profiles.apiUrlOf(name);
    return !!url && sameInstallation(url, installation);
  });
}

function preferred(
  matches: string[],
  environment: string,
  profiles: ProfileSource,
): string {
  const active = profiles.active();
  for (const candidate of [
    active,
    environment,
    ProfileManager.DEFAULT_PROFILE,
  ]) {
    if (matches.includes(candidate)) return candidate;
  }
  return matches[0];
}

/**
 * The address a request goes to is always the profile's own: a committed link
 * names a profile, it never redirects one, so a link pointing elsewhere cannot
 * carry a developer's key to a server of its choosing.
 */
export function resolveProfile(
  environment: string,
  entry: LinkEnvironment,
  profiles: ProfileSource = localProfiles,
): ProfileResolution {
  const all = profiles.list();
  const matches = matchingProfiles(entry.installation, profiles);
  const install = normaliseInstallation(entry.installation);

  if (entry.profile) {
    if (!all.includes(entry.profile)) {
      return {
        status: 'unresolved',
        problem: `Profile "${entry.profile}", pinned for ${environment}, does not exist on this machine.`,
        fix: createProfileCommand(entry.profile, entry.installation),
      };
    }
    const url = profiles.apiUrlOf(entry.profile);
    if (!url || !sameInstallation(url, entry.installation)) {
      const other = matches[0];
      return {
        status: 'unresolved',
        problem: `Profile "${entry.profile}" points at ${url ?? 'no installation'}, not ${install}.`,
        fix: other
          ? `flui link --profile ${environment}=${other}`
          : createProfileCommand(
              suggestedProfileName(environment, new Set(all)),
              entry.installation,
            ),
      };
    }
    return {
      status: 'found',
      profile: entry.profile,
      apiUrl: url,
      pinned: true,
      alternatives: [],
    };
  }

  if (!matches.length) {
    return {
      status: 'unresolved',
      problem: `No profile on this machine points at ${install}.`,
      fix: createProfileCommand(
        suggestedProfileName(environment, new Set(all)),
        entry.installation,
      ),
    };
  }
  const profile = preferred(matches, environment, profiles);
  return {
    status: 'found',
    profile,
    apiUrl: profiles.apiUrlOf(profile) as string,
    pinned: false,
    alternatives: matches.filter((m) => m !== profile),
  };
}
