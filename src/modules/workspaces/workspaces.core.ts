import { CronExpressionParser } from 'cron-parser';
import type { WorkspaceSize } from './workspace-manifests';

export const WORKSPACE_STATUS = {
  STOPPED: 'stopped',
  STARTING: 'starting',
  RUNNING: 'running',
  STOPPING: 'stopping',
  FAILED: 'failed',
  DELETING: 'deleting',
} as const;

export type WorkspaceStatus =
  (typeof WORKSPACE_STATUS)[keyof typeof WORKSPACE_STATUS];

/** Why it is as it is, when that is not simply what its owner asked for. */
export const WORKSPACE_REASON = {
  IDLE: 'idle',
  NO_ROOM: 'no_room',
  SLOW_START: 'slow_start',
  VOLUME: 'volume_unavailable',
  IMAGE: 'image_unavailable',
  NOT_ISOLATED: 'not_isolated',
  ACCESS_LOST: 'access_lost',
  BLOCKED: 'blocked',
  RESTARTED: 'restarted',
  UNKNOWN: 'unknown',
} as const;

export type WorkspaceReason =
  (typeof WORKSPACE_REASON)[keyof typeof WORKSPACE_REASON];

export const WORKSPACE_CODE = {
  FOR_PEOPLE: 'WORKSPACES_ARE_FOR_PEOPLE',
  SIGN_IN_AGAIN: 'SIGN_IN_AGAIN',
  OFF: 'WORKSPACES_ARE_OFF',
  TOO_MANY: 'TOO_MANY_WORKSPACES',
  NO_ROOM: 'NO_ROOM_FOR_WORKSPACE',
  NOT_ISOLATED: 'SERVERS_NOT_ISOLATED',
  BUSY: 'WORKSPACE_BUSY',
  BLOCKED: 'WORKSPACE_BLOCKED',
  NOT_ON: 'WORKSPACE_IS_OFF',
  GOING: 'WORKSPACE_IS_BEING_DELETED',
  OUT_OF_REACH: 'WORKSPACE_CANNOT_REACH',
  NO_DESTINATION: 'NO_BACKUP_DESTINATION',
} as const;

export const USE_KIND = {
  TERMINAL: 'terminal',
  JOB: 'job',
} as const;

export type UseKind = (typeof USE_KIND)[keyof typeof USE_KIND];

/** A terminal says it is still there every third of this. */
export const TERMINAL_USE_S = 90;
export const START_LIMIT_MS = 5 * 60_000;
export const IDLE_BOUNDS = { min: 5, max: 1_440, usual: 30 } as const;
export const FILES_BOUNDS = { min: 1, max: 200, usual: 10 } as const;
export const HOME_GB = 10;
export const WORKSPACE_NAME_MAX = 60;
export const TERMINAL_NAME = /^[a-z0-9-]{1,30}$/;

export const COPY_STATUS = {
  RUNNING: 'running',
  DONE: 'done',
  FAILED: 'failed',
} as const;

export type CopyStatus = (typeof COPY_STATUS)[keyof typeof COPY_STATUS];
export type CopyTrigger = 'daily' | 'manual';

const DAY_MS = 24 * 3_600_000;
const AFTER_FAILURE_MS = 6 * 3_600_000;

/** Once a day, only when it was used since the last one, and sooner after a failure. */
export function copyDue(
  workspace: {
    generation: number;
    lastUsedAt: Date;
    lastBackupAt: Date | null;
  },
  last: { status: CopyStatus; createdAt: Date } | null,
  now: Date,
): boolean {
  if (!workspace.generation) return false;
  if (last?.status === COPY_STATUS.RUNNING) return false;
  const { lastBackupAt, lastUsedAt } = workspace;
  if (lastBackupAt && lastUsedAt <= lastBackupAt) return false;
  if (!last) return true;
  const wait = last.status === COPY_STATUS.FAILED ? AFTER_FAILURE_MS : DAY_MS;
  return now.getTime() - last.createdAt.getTime() >= wait;
}

export const FOLDERS_SHOWN = 100;
const NAME_MAX = 40;
const PATH_MAX = 4_096;

const listOf = (value: unknown, most: number): unknown[] => {
  if (!Array.isArray(value)) throw new Error('Not a list');
  return value.slice(0, most);
};

const field = (value: unknown, name: string): unknown =>
  value && typeof value === 'object'
    ? (value as Record<string, unknown>)[name]
    : undefined;

const textOr = <T>(value: unknown, most: number, otherwise: T) =>
  typeof value === 'string' && value ? value.slice(0, most) : otherwise;

export const TERMINAL_STATE = {
  /** The program in front is writing. */
  WORKING: 'working',
  /** It is still there and went quiet: most likely it waits for somebody. */
  WAITING: 'waiting',
  /** Nothing but the shell. */
  IDLE: 'idle',
} as const;

export type TerminalState =
  (typeof TERMINAL_STATE)[keyof typeof TERMINAL_STATE];

const TERMINAL_STATES = Object.values(TERMINAL_STATE);

export interface SeenTerminal {
  name: string;
  attached: boolean;
  state?: TerminalState;
}

/**
 * What a Workspace answers comes from inside it, where its owner can replace
 * any program, so only the shape that is expected is kept.
 */
export function activitySaid(answer: string): {
  busy: string[];
  terminals: SeenTerminal[];
} {
  const said: unknown = JSON.parse(answer);
  return {
    busy: listOf(field(said, 'busy'), 20)
      .filter((name): name is string => typeof name === 'string')
      .map((name) => name.slice(0, NAME_MAX)),
    terminals: listOf(field(said, 'terminals'), 20)
      .map((t) => ({
        name: textOr(field(t, 'name'), NAME_MAX, ''),
        attached: field(t, 'attached') === true,
        state: TERMINAL_STATES.find((s) => s === field(t, 'state')),
      }))
      .filter((t) => TERMINAL_NAME.test(t.name)),
  };
}

export function foldersSaid(answer: string) {
  return listOf(JSON.parse(answer), FOLDERS_SHOWN)
    .map((f) => ({
      path: textOr(field(f, 'path'), PATH_MAX, ''),
      repository: field(f, 'repository') === true,
      branch: textOr(field(f, 'branch'), 250, null),
      copyOf: textOr(field(f, 'copyOf'), PATH_MAX, null),
    }))
    .filter((f) => f.path.startsWith('/work/'));
}

/** The version of each agent that is there. */
export function agentsSaid(answer: string): Partial<Record<AgentName, string>> {
  const said: unknown = JSON.parse(answer);
  return Object.fromEntries(
    AGENT_NAMES.filter(
      (name) =>
        said &&
        typeof said === 'object' &&
        Object.prototype.hasOwnProperty.call(said, name),
    ).map((name) => [name, textOr(field(said, name), NAME_MAX, 'installed')]),
  );
}

/** A job and a conversation are told on their own. */
const OF_FLUI = new Set(['workspace-job', 'agent-chat']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'fish', 'dash']);

/** What a person would call running: a job is told on its own, a shell says nothing beside what it runs. */
export function namedRunning(busy: readonly string[]): string[] {
  const told = busy.filter((name) => !OF_FLUI.has(name));
  const programs = told.filter((name) => !SHELLS.has(name));
  if (programs.length) {
    // What Node calls its first thread, when the program did not name itself.
    return [...new Set(programs.map((p) => (p === 'MainThread' ? 'node' : p)))];
  }
  return told.length < busy.length ? [] : told;
}

export const JOB_STATUS = {
  WAITING: 'waiting',
  RUNNING: 'running',
  DONE: 'done',
  FAILED: 'failed',
  MISSED: 'missed',
  UNCERTAIN: 'uncertain',
  CANCELLED: 'cancelled',
} as const;

export type JobStatus = (typeof JOB_STATUS)[keyof typeof JOB_STATUS];

export const JOB_OPEN: readonly JobStatus[] = [
  JOB_STATUS.WAITING,
  JOB_STATUS.RUNNING,
];

export const JOB_REASON = {
  CHANGED: 'changed',
  PAUSED: 'paused',
  ACCESS_LOST: 'access_lost',
  BLOCKED: 'blocked',
  NO_ROOM: 'no_room',
  NOT_READY: 'not_ready',
  FLUI_WAS_OFF: 'flui_was_off',
  TIMED_OUT: 'timed_out',
  EXIT_CODE: 'exit_code',
  INTERRUPTED: 'interrupted',
  STILL_RUNNING: 'still_running',
} as const;

export type JobReason = (typeof JOB_REASON)[keyof typeof JOB_REASON];

export const JOB_BOUNDS = {
  lateMinutes: { min: 1, max: 720, usual: 30 },
  timeoutMinutes: { min: 1, max: 720, usual: 60 },
} as const;

export const JOBS_PER_WORKSPACE = 20;
export const JOB_TRIES = 3;

const MIN_PREPARE_MS = 2 * 60_000;
const MAX_PREPARE_MS = 10 * 60_000;

/** How long before a job the Workspace is started: twice what its last start took. */
export function prepareMs(lastStartSeconds: number | null | undefined): number {
  const wanted = (lastStartSeconds ?? 0) * 2_000;
  return Math.min(MAX_PREPARE_MS, Math.max(MIN_PREPARE_MS, wanted));
}

/**
 * The next time after `after`. Read in the time zone of the schedule, so a
 * daily job keeps its hour on the clock when the clocks change. 02:30 on
 * the night the clocks skip it runs at 03:30, and on the night they repeat it
 * runs once, the first time round.
 */
export function nextOccurrence(
  cron: string,
  timezone: string,
  after: Date,
): Date | null {
  try {
    const next = CronExpressionParser.parse(cron, {
      currentDate: after,
      tz: timezone,
    }).next();
    return next.toDate();
  } catch {
    return null;
  }
}

/**
 * The appointments that went by while nobody looked: only the last one may
 * still run, the ones before it are over.
 */
export function overdue(
  cron: string,
  timezone: string,
  firstDue: Date,
  now: Date,
): { latest: Date; skipped: number } {
  let latest = firstDue;
  let skipped = 0;
  for (let i = 0; i < 1_000; i++) {
    const next = nextOccurrence(cron, timezone, latest);
    if (!next || next.getTime() > now.getTime()) return { latest, skipped };
    latest = next;
    skipped++;
  }
  // Every minute for more than a day: jump to the present.
  const back = CronExpressionParser.parse(cron, {
    currentDate: now,
    tz: timezone,
  });
  return { latest: back.prev().toDate(), skipped };
}

export interface IdleFacts {
  status: WorkspaceStatus;
  keepOn: boolean;
  idleMinutes: number;
  lastUsedAt: Date;
  /** Reservations that still hold, jobs waiting or running included. */
  uses: number;
  /** Programs that are running, by name. */
  busy: string[] | null;
  nextJobAt: Date | null;
  prepareMs: number;
}

export type IdleAnswer = 'stop' | 'used' | 'wait';

/** Not knowing what runs inside is a reason to leave it on. */
export function idleAnswer(facts: IdleFacts, now: Date): IdleAnswer {
  if (facts.status !== WORKSPACE_STATUS.RUNNING) return 'wait';
  if (facts.uses > 0) return 'used';
  if (facts.busy === null) return 'wait';
  if (facts.busy.length > 0) return 'used';
  if (facts.keepOn) return 'wait';
  const soon =
    !!facts.nextJobAt &&
    facts.nextJobAt.getTime() - now.getTime() <= facts.prepareMs + 60_000;
  if (soon) return 'wait';
  const idleFor = now.getTime() - facts.lastUsedAt.getTime();
  return idleFor >= facts.idleMinutes * 60_000 ? 'stop' : 'wait';
}

export const AGENTS = {
  claude: { label: 'Claude Code', maker: 'Anthropic', command: 'claude' },
  codex: { label: 'Codex', maker: 'OpenAI', command: 'codex' },
  opencode: { label: 'OpenCode', maker: 'OpenCode', command: 'opencode' },
  pi: { label: 'Pi', maker: 'Earendil', command: 'pi' },
  vibe: { label: 'Mistral Vibe', maker: 'Mistral AI', command: 'vibe' },
} as const;

export type AgentName = keyof typeof AGENTS;

export const AGENT_NAMES = Object.keys(AGENTS) as AgentName[];

export interface Opening {
  do: 'install' | 'run';
  agent: AgentName;
}

/** Handed over at its start, so nothing is written in the person's own settings. */
const WITH_FLUI = JSON.stringify({
  mcpServers: { flui: { command: 'flui', args: ['mcp'] } },
}).replaceAll('"', String.raw`\"`);

/**
 * What a terminal starts with. Chosen from this list by name: a page never
 * hands Flui a command to run. It goes between single quotes, so it holds none.
 * One asked for and not there yet is installed first.
 */
export function openingCommand(
  opening: Opening | undefined,
  /** Whether this Workspace has a key of its own for Flui. */
  reachesFlui = false,
): string | null {
  if (!opening || !AGENT_NAMES.includes(opening.agent)) return null;
  const start =
    opening.agent === 'claude' && reachesFlui
      ? `claude --mcp-config "${WITH_FLUI}"`
      : AGENTS[opening.agent].command;
  return opening.do === 'install'
    ? `workspace-client install ${opening.agent} && ${start}`
    : `command -v ${AGENTS[opening.agent].command} >/dev/null || workspace-client install ${opening.agent} && ${start}`;
}

export type { WorkspaceSize };
