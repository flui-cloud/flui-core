import chalk from 'chalk';
import type { SandboxSettings } from './sandbox-client';

const from = (source: 'set' | 'environment'): string =>
  chalk.dim(source === 'set' ? '(set here)' : '(from the environment)');

function clusterWarning(s: SandboxSettings): string {
  if (s.clusterStatus === undefined || s.clusterStatus === 'ready') return '';
  const state =
    s.clusterStatus === null || s.clusterStatus === 'deleted'
      ? 'no longer exists'
      : `is ${s.clusterStatus}`;
  return chalk.red(
    ` ${state}: no guest can get an area until it is ready or another is chosen`,
  );
}

/** The three settings as a person reads them, each with where it comes from. */
export function sandboxSettingsLines(s: SandboxSettings): string[] {
  const door = s.acceptingClaims
    ? chalk.green('open: a guest’s first deploy takes an area')
    : chalk.yellow(
        'paused: guests can look around, only people you invited can deploy',
      );
  const cluster = s.clusterId
    ? `${s.clusterName ?? s.clusterId}${clusterWarning(s)}`
    : chalk.red('none');
  const slots =
    s.maxSlots === 0
      ? '0, every newcomer goes on the waiting list'
      : String(s.maxSlots);
  return [
    `   Demo       ${s.enabled ? 'on' : chalk.red('off in the environment')}`,
    `   New areas  ${door} ${from(s.acceptingClaimsSource)}`,
    `   Cluster    ${cluster} ${from(s.clusterSource)}`,
    `   Areas      at most ${slots} ${from(s.maxSlotsSource)}; ${s.claimedAreas} held now${inMemory(s)}`,
    ...requestLines(s),
  ];
}

/** Absent on an older installation, null while the cluster cannot be read. */
function inMemory(s: SandboxSettings): string {
  const { slotsInMemory: room } = s;
  if (room === undefined || room === null) return '';
  const text = `; the memory in use has room for ${room}`;
  return room < s.maxSlots ? chalk.yellow(text) : text;
}

/** Older installations do not report the request settings: no line then. */
function requestLines(s: SandboxSettings): string[] {
  if (s.trialRequestToken === undefined) return [];
  const page = s.trialRequestUrl
    ? `${s.trialRequestUrl} ${from(s.trialRequestUrlSource ?? 'environment')}`
    : chalk.dim('none: a guest without an invitation is sent nowhere');
  const token = s.trialRequestToken
    ? `${chalk.green('set')}: a service of yours can invite people as they ask ${from(s.trialRequestTokenSource ?? 'environment')}`
    : chalk.dim('none: requests are invited by hand only');
  return [`   Requests   ${page}`, `   Token      ${token}`];
}
