import { Args, Errors, Flags } from '@oclif/core';
import chalk from 'chalk';
import { tableOf, when } from './alert-history';
import { agentRequestsApi } from './agent-requests';
import { ProjectClient } from './project-client';

interface Named {
  id: string;
  name: string;
}

export interface WorkspaceView extends Named {
  status: string;
  reason?: string | null;
  cluster: Named;
  projects: Named[];
  size: string;
  filesGb: number;
  idleMinutes: number;
  keepOn: boolean;
  running: string[];
  terminals: { name: string }[];
  offAt?: string | null;
  nextOnAt?: string | null;
  jobsPaused: boolean;
  blocked: boolean;
  lastBackupAt?: string | null;
  lastBackupError?: string | null;
}

export interface WorkspaceJobView extends Named {
  command: string;
  folder: string;
  schedule: string;
  timezone: string;
  enabled: boolean;
  nextAt?: string | null;
  last?: WorkspaceJobRunView | null;
}

export interface WorkspaceJobRunView {
  id: string;
  jobName: string;
  status: string;
  reason?: string | null;
  dueAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  exitCode?: number | null;
  skipped: number;
}

export interface WorkspaceBackupView {
  id: string;
  workspaceId?: string | null;
  workspaceName: string;
  destination: string;
  status: string;
  trigger: string;
  sizeBytes?: number | null;
  createdAt: string;
  broughtBack?: string | null;
  broughtBackTo?: string | null;
}

const REASON: Record<string, string> = {
  idle: 'nobody was using it',
  no_room: 'not enough free memory',
  slow_start: 'it took too long to start',
  volume_unavailable: 'its files could not be reached',
  image_unavailable: 'its environment could not be downloaded',
  access_lost: 'you may no longer have one',
  blocked: 'held by whoever runs the installation',
  restarted: 'it restarted by itself',
  changed: 'the job was changed',
  paused: 'jobs are paused',
  not_ready: 'the Workspace was not ready in time',
  flui_was_off: 'Flui was not running',
  timed_out: 'it took too long',
  exit_code: 'it ended with an error',
  interrupted: 'it was cut off half way, check what it did',
  still_running: 'the one before it had not finished',
};

const PAINT: Record<string, (text: string) => string> = {
  running: chalk.green,
  done: chalk.green,
  starting: chalk.cyan,
  stopping: chalk.cyan,
  failed: chalk.red,
  missed: chalk.yellow,
  uncertain: chalk.yellow,
};

const NAMES: Record<string, string> = {
  running: 'on',
  stopped: 'off',
};

const because = (state: string, reason?: string | null) => {
  const why = reason ? REASON[reason] : undefined;
  return why ? `${state} (${why})` : state;
};

export function stateOf(w: WorkspaceView): string {
  const paint = PAINT[w.status] ?? chalk.dim;
  return paint(because(NAMES[w.status] ?? w.status, w.reason));
}

/** What the clock will do to it, whichever comes first. */
export function nextOf(w: WorkspaceView): string {
  if (w.offAt) return `off at ${when(w.offAt)}`;
  if (w.nextOnAt) return `on at ${when(w.nextOnAt)}`;
  return w.keepOn && w.status === 'running' ? 'stays on' : '-';
}

export function workspacesTable(workspaces: WorkspaceView[]): string {
  return tableOf(
    ['ID', 'NAME', 'PROJECTS', 'SIZE', 'NEXT (UTC)', 'STATE'],
    workspaces.map((w) => [
      w.id,
      w.name,
      w.projects.map((p) => p.name).join(', ') || '-',
      w.size,
      nextOf(w),
      stateOf(w),
    ]),
  );
}

export const runState = (run: WorkspaceJobRunView): string =>
  (PAINT[run.status] ?? chalk.dim)(because(run.status, run.reason));

export function jobsTable(jobs: WorkspaceJobView[]): string {
  return tableOf(
    ['ID', 'NAME', 'SCHEDULE', 'TIME ZONE', 'NEXT (UTC)', 'LAST'],
    jobs.map((j) => [
      j.id,
      j.name,
      j.schedule,
      j.timezone,
      j.enabled ? when(j.nextAt) : 'off',
      j.last ? runState(j.last) : '-',
    ]),
  );
}

export function runsTable(runs: WorkspaceJobRunView[]): string {
  return tableOf(
    ['DUE (UTC)', 'JOB', 'STARTED', 'ENDED', 'RESULT'],
    runs.map((r) => [
      when(r.dueAt),
      r.jobName,
      when(r.startedAt),
      when(r.finishedAt),
      runState(r) + (r.skipped ? `, ${r.skipped} before it skipped` : ''),
    ]),
  );
}

export function sizeOf(bytes?: number | null): string {
  if (bytes === null || bytes === undefined) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit ? value.toFixed(1) : value} ${units[unit]}`;
}

export function backupsTable(backups: WorkspaceBackupView[]): string {
  return tableOf(
    ['ID', 'WHEN (UTC)', 'WORKSPACE', 'SIZE', 'DESTINATION', 'STATE'],
    backups.map((b) => [
      b.id,
      when(b.createdAt),
      b.workspaceId ? b.workspaceName : `${b.workspaceName} (deleted)`,
      sizeOf(b.sizeBytes),
      b.destination,
      (PAINT[b.status] ?? chalk.dim)(b.status) + broughtBack(b),
    ]),
  );
}

function broughtBack(b: WorkspaceBackupView): string {
  if (b.broughtBack === 'running') return ', being brought back';
  if (b.broughtBack === 'failed') return ', could not be brought back';
  return b.broughtBack === 'done' ? `, brought back to ${b.broughtBackTo}` : '';
}

/** By its ID, or by its name when only one has it. */
export function pick<T extends Named>(
  rows: T[],
  nameOrId: string,
  what: string,
  listedBy: string,
): T {
  const wanted = nameOrId.toLowerCase();
  const found = rows.filter(
    (r) => r.id === nameOrId || r.name.toLowerCase() === wanted,
  );
  if (found.length === 1) return found[0];
  throw new Errors.CLIError(
    found.length
      ? `More than one ${what} is named "${nameOrId}". Use the ID from \`${listedBy}\`.`
      : `There is no ${what} "${nameOrId}". See \`${listedBy}\`.`,
    { exit: 1 },
  );
}

export async function findWorkspace(nameOrId: string): Promise<WorkspaceView> {
  return pick(
    await agentRequestsApi().get<WorkspaceView[]>('/workspaces'),
    nameOrId,
    'Workspace',
    'flui workspaces list',
  );
}

export async function findJob(
  workspaceId: string,
  nameOrId: string,
): Promise<WorkspaceJobView> {
  return pick(
    await agentRequestsApi().get<WorkspaceJobView[]>(
      `/workspaces/${workspaceId}/jobs`,
    ),
    nameOrId,
    'job',
    'flui workspaces jobs list <workspace>',
  );
}

export const workspaceArg = {
  workspace: Args.string({
    description: 'Its name, or its ID from `flui workspaces list`',
    required: true,
  }),
};

export const settingFlags = {
  size: Flags.string({
    description: 'How much CPU and memory it may use',
    options: ['small', 'medium', 'large'],
  }),
  project: Flags.string({
    description:
      'A project the agents in it may see through Flui. Without it, none. Repeat it',
    multiple: true,
  }),
  'off-after': Flags.integer({
    description: 'Minutes without use before it is turned off',
  }),
  'keep-on': Flags.boolean({
    description:
      'Never turn it off for lack of use, for timers of your own that Flui cannot see',
    allowNo: true,
  }),
};

export interface SettingFlagValues {
  size?: string;
  project?: string[];
  'off-after'?: number;
  'keep-on'?: boolean;
}

/** Only what was passed: what is left out keeps its value, or gets the usual one. */
export async function settingsOf(
  flags: SettingFlagValues,
  project = (name: string) => ProjectClient.fromConfig().resolveId(name),
): Promise<Record<string, unknown>> {
  return defined({
    size: flags.size,
    projectIds: flags.project
      ? await Promise.all(flags.project.map(project))
      : undefined,
    idleMinutes: flags['off-after'],
    keepOn: flags['keep-on'],
  });
}

export function defined(
  values: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  );
}

export const jobFlags = {
  at: Flags.string({
    description: 'When, as a cron schedule, e.g. "0 9 * * 1-5"',
  }),
  'time-zone': Flags.string({
    description:
      'The time zone of the schedule. Left out: the one of this computer',
  }),
  folder: Flags.string({ description: 'Where to run it, inside /work' }),
  'may-be-late': Flags.integer({
    description:
      'Minutes after its time it may still start. Then it is skipped',
  }),
  'at-most': Flags.integer({
    description: 'Minutes it may take before it is ended',
  }),
};
