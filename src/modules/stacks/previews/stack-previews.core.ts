import type { StackInstanceVersion } from '../entities/stack-instance.entity';

/** What Flui does by itself for the pull requests of a stack. Each one alone, and all off to begin with. */
export interface PreviewSwitches {
  /** Makes one when a pull request is opened. */
  create: boolean;
  /** Brings one to every new commit. */
  update: boolean;
  /** Removes one when its pull request is closed or merged. */
  remove: boolean;
  /** Makes one again when a pull request is reopened. */
  recreate: boolean;
  /** Says on each pull request how its instance is. */
  comment: boolean;
}

/** What becomes of the data in an instance when the history of its pull request is rewritten. */
export const ON_FORCE_PUSH = ['keep', 'recreate'] as const;

export interface StackPreviewSettings extends PreviewSwitches {
  /** Kept when left out, as in every settings saved before there was a choice. */
  onForcePush?: (typeof ON_FORCE_PUSH)[number];
  /** How long each one lasts. As any other temporary instance when null. */
  hours: number | null;
  /** How long after its pull request is closed `remove` waits. At once when null, or not there. */
  removeAfterHours?: number | null;
  /** Their databases are backed up before Flui removes one by itself. Not when it is not there. */
  lastBackup?: boolean;
  /** The cluster of the stack when null. */
  clusterId: string | null;
  /** Whoever saved them last with something on: what Flui does by itself is done in their name. */
  by: string | null;
  /** When making them by itself was turned on. A pull request opened before waits for its next commit. */
  since: string | null;
}

/** Pull requests of other repositories: whose code it is, nobody here answers for. */
export interface ForkPreviewSettings {
  /** The only cluster it runs on. Never the one of the stack, nor the control cluster. */
  clusterId: string;
  /** The administrator who allowed it: what Flui does by itself for them is done in their name. */
  by: string;
  at: string;
}

export const SWITCHES = [
  'create',
  'update',
  'remove',
  'recreate',
  'comment',
] as const;

export const PREVIEWS_OFF: StackPreviewSettings = {
  create: false,
  update: false,
  remove: false,
  recreate: false,
  comment: false,
  hours: null,
  removeAfterHours: null,
  lastBackup: false,
  clusterId: null,
  by: null,
  since: null,
};

/** Where the instance of a pull request goes. */
export const clusterFor = (
  {
    clusterId,
    previews,
    forkPreviews,
  }: {
    clusterId: string;
    previews: StackPreviewSettings | null;
    forkPreviews?: ForkPreviewSettings | null;
  },
  { fork }: { fork: boolean },
): string =>
  fork ? forkPreviews.clusterId : (previews?.clusterId ?? clusterId);

export const isOn = (
  settings: PreviewSwitches | null | undefined,
): settings is StackPreviewSettings =>
  !!settings && SWITCHES.some((name) => settings[name]);

/** Whether a body turns something on, as an agent is asked about before it is checked. */
export function turnsPreviewsOn(body: unknown): boolean {
  const said = (body ?? {}) as Record<string, unknown>;
  const set = (value: unknown) => value != null && value !== false;
  return (
    SWITCHES.some((name) => set(said[name])) ||
    (said.onForcePush != null && said.onForcePush !== 'keep') ||
    ['setUp', 'takeAway'].some(
      (name) =>
        set(said[name]) && !(Array.isArray(said[name]) && !said[name].length),
    )
  );
}

/** For the question an agent has to put to a person first. */
export const previewsClause = (body: unknown): string | undefined =>
  (body as { lastBackup?: unknown } | null | undefined)?.lastBackup === true
    ? 'and back up the databases of each instance before Flui removes it by itself'
    : undefined;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** How long `remove` leaves the instance of a closed one there. */
export const waitOf = (settings: StackPreviewSettings | null): number =>
  settings?.remove ? (settings.removeAfterHours ?? 0) * HOUR : 0;

/** When the instance of a pull request goes away: closing it can only bring its own end closer. */
export function goesAwayAt(
  { open, closedAt }: { open: boolean; closedAt: Date | null },
  { expiresAt }: { expiresAt: Date },
  settings: StackPreviewSettings | null,
): Date {
  if (open || !closedAt || !settings?.remove) return expiresAt;
  return new Date(
    Math.min(expiresAt.getTime(), closedAt.getTime() + waitOf(settings)),
  );
}

/** How long to leave what has waited this long already: a build takes minutes, and a person hours. */
export const lookAgainIn = (waited: number): number => {
  if (waited < 30 * MINUTE) return 5 * MINUTE;
  return waited < 6 * HOUR ? HOUR : 6 * HOUR;
};

const PREFIX = 'pull-request:';

/** The key of the one instance a stack has for a pull request, whoever asked for it. */
export const previewKey = (
  githubRepositoryId: string,
  number: number | '%',
): string => `${PREFIX}${githubRepositoryId}:${number}`;

export const isPreviewKey = (originKey: string | undefined): boolean =>
  !!originKey?.startsWith(PREFIX);

/** The pull request a key is of, or null when it is of something else. */
export function pullRequestOf(
  originKey: string,
): { githubRepositoryId: string; number: number } | null {
  if (!isPreviewKey(originKey)) return null;
  const [githubRepositoryId, number] = originKey
    .slice(PREFIX.length)
    .split(':');
  return Number.isInteger(Number(number))
    ? { githubRepositoryId, number: Number(number) }
    : null;
}

/** The number, when the key is of a pull request of this repository. */
export function numberIn(
  originKey: string,
  githubRepositoryId: string,
): number | null {
  const of = pullRequestOf(originKey);
  return of?.githubRepositoryId === githubRepositoryId ? of.number : null;
}

/** The commit of a pull request an instance was last asked to run. */
export function commitOf(
  { versions }: { versions: StackInstanceVersion[] },
  number: number,
): string | null {
  return (
    versions.find((v) => v.from === 'pull_request' && v.ref === String(number))
      ?.commit ?? null
  );
}
