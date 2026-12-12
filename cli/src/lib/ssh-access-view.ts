import chalk from 'chalk';
import { stripVTControlCharacters } from 'node:util';
import { ApiClient } from './api-client';
import { ConfigStorage } from './config-storage';
import { keyLabel } from './ssh-key-trial';

export interface SshKey {
  type: string;
  fingerprint: string;
  comment?: string;
  usable: boolean;
  lastLogin?: string;
}

export interface SshAccessNode {
  name: string;
  address?: string;
  port?: number;
  user?: string;
  reachable: boolean;
  problem?: string;
  passwordLogin: 'on' | 'off' | 'unknown';
  rootLogin: 'password' | 'keys' | 'off' | 'unknown';
  fluiRule: boolean;
  personalKeys: SshKey[];
  sshFrom?: 'flui-only' | 'everyone';
}

export interface SshAccessView {
  clusterId: string;
  ownServers: boolean;
  passwordLogin: 'on' | 'off' | 'mixed' | 'unknown';
  withoutPersonalKey: string[];
  /** Absent from an instance older than the CLI. */
  keyNotTried?: string[];
  nodes: SshAccessNode[];
}

export interface SshAccessChange {
  fingerprint?: string;
  nodes: {
    name: string;
    outcome: 'changed' | 'unchanged' | 'failed';
    problem?: string;
  }[];
}

/** Changes run server by server over SSH, and turning passwords off logs in twice on each. */
const CHANGE_TIMEOUT_MS = 300_000;

export function sshAccessApi(): ApiClient {
  const storage = new ConfigStorage();
  return new ApiClient({
    baseUrl: storage.getApiUrlOrThrow(),
    apiKey: storage.getApiKeyOrThrow(),
    timeout: CHANGE_TIMEOUT_MS,
  });
}

export const sshAccessPath = (clusterId: string, rest = '') =>
  `/infrastructure/clusters/${encodeURIComponent(clusterId)}/ssh-access${rest}`;

const PASSWORD: Record<string, (s: string) => string> = {
  on: chalk.yellow,
  off: chalk.green,
  unknown: chalk.dim,
};

const SSH_FROM: Record<NonNullable<SshAccessNode['sshFrom']>, string> = {
  'flui-only': chalk.green('Flui only'),
  everyone: 'everyone',
};

const SSH_FROM_WIDTH = 13;

const ROOT: Record<SshAccessNode['rootLogin'], string> = {
  password: 'with password',
  keys: 'keys only',
  off: 'not allowed',
  unknown: 'unknown',
};

const visible = (text: string) => stripVTControlCharacters(text).length;

export function loggedInAgo(iso: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export function wayInLines(
  view: Pick<SshAccessView, 'ownServers' | 'nodes'>,
  cluster: string,
): string[] {
  const ssh = chalk.cyan(`flui ssh ${cluster}/<server>`);
  if (!view.ownServers) {
    return [
      `${ssh} is the way in.`,
      'A personal key works wherever SSH is open to you; the provider console is the last resort.',
    ];
  }
  if (view.nodes.some((n) => n.sshFrom === 'flui-only')) {
    return [
      `${ssh} is the way in: SSH on these servers answers only Flui's control.`,
      'Without the control, the provider console, with the root password, is the way in.',
    ];
  }
  return [
    'Your own key logs you in directly, with or without Flui.',
    `${ssh} works too, with a certificate Flui signs for a few minutes.`,
    'The provider console, with the root password, is the last resort.',
  ];
}

export function printSshAccess(
  log: (line: string) => void,
  cluster: string,
  view: SshAccessView,
): void {
  log('');
  log(
    `  ${chalk.bold(cluster)}${view.ownServers ? chalk.dim(' · your own servers') : ''}`,
  );
  log('');
  const width = Math.max(6, ...view.nodes.map((n) => n.name.length)) + 2;
  const from = view.ownServers;
  log(
    chalk.dim(
      `  ${'SERVER'.padEnd(width)}${from ? 'SSH FROM'.padEnd(SSH_FROM_WIDTH) : ''}${'PASSWORD'.padEnd(10)}${'ROOT'.padEnd(15)}PERSONAL KEYS`,
    ),
  );
  for (const n of view.nodes) {
    if (!n.reachable) {
      log(`  ${n.name.padEnd(width)}${chalk.red(n.problem ?? 'not read')}`);
      continue;
    }
    const paint = PASSWORD[n.passwordLogin] ?? ((s: string) => s);
    const usable = n.personalKeys.filter((k) => k.usable);
    const keys = usable.length
      ? usable
          .map(
            (k) =>
              keyLabel(k) +
              (k.lastLogin
                ? chalk.dim(` (logged in ${loggedInAgo(k.lastLogin)})`)
                : ''),
          )
          .join(', ')
      : chalk.yellow('none');
    const reach = n.sshFrom ? SSH_FROM[n.sshFrom] : chalk.dim('unknown');
    const fromCell = from
      ? `${reach}${' '.repeat(Math.max(1, SSH_FROM_WIDTH - visible(reach)))}`
      : '';
    log(
      `  ${n.name.padEnd(width)}${fromCell}${paint(n.passwordLogin.padEnd(10))}${ROOT[n.rootLogin].padEnd(15)}${keys}`,
    );
  }
  log('');
  for (const line of wayInLines(view, cluster)) log(chalk.dim(`  ${line}`));
  const next: string[] = [];
  if (view.withoutPersonalKey.length) {
    next.push(`flui cluster ssh-access add-key ${cluster}`);
  }
  if (view.withoutPersonalKey.length || view.keyNotTried?.length) {
    next.push(`flui cluster ssh-access try-key ${cluster}`);
  }
  if (view.passwordLogin === 'on' || view.passwordLogin === 'mixed') {
    next.push(`flui cluster ssh-access password ${cluster} off`);
  }
  if (next.length) {
    log('');
    log(
      `  Next: ${next.map((c) => chalk.cyan(c)).join(chalk.dim('  then  '))}`,
    );
  }
  log('');
}

export function printSshChange(
  log: (line: string) => void,
  change: SshAccessChange,
  done: string,
): boolean {
  log('');
  for (const n of change.nodes) {
    if (n.outcome === 'failed') {
      log(`  ${chalk.red('✗')} ${n.name}  ${n.problem ?? 'failed'}`);
    } else {
      const what = n.outcome === 'changed' ? done : 'already so';
      log(`  ${chalk.green('✓')} ${n.name}  ${chalk.dim(what)}`);
    }
  }
  log('');
  return change.nodes.every((n) => n.outcome !== 'failed');
}
