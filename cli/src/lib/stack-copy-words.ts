import chalk from 'chalk';
import { formatBytes } from './format-bytes';

export const mib = (count: number) => formatBytes(count * 1024 * 1024);

export const cores = (millicores: number) => `${millicores / 1000} CPU`;

export function untilNow(iso: string, now = new Date()): string {
  const minutes = Math.round((Date.parse(iso) - now.getTime()) / 60_000);
  const away = Math.abs(minutes);
  const [d, h, m] = [
    Math.floor(away / 1440),
    Math.floor((away % 1440) / 60),
    away % 60,
  ];
  const hours = h ? `${h}h ${m}m` : `${m}m`;
  const text = d ? `${d}d ${h}h` : hours;
  return minutes < 0 ? `${text} ago` : `in ${text}`;
}

export const moment = (iso: string): string =>
  `${new Date(iso).toLocaleString()} (${untilNow(iso)})`;

const STATES: Record<string, string> = {
  requested: 'requested',
  preparing: 'being prepared',
  ready: 'ready',
  asleep: 'asleep',
  failed: 'failed',
  needs_check: 'its data needs a check',
  removing: 'being removed',
  removal_blocked: 'removal blocked',
  abandoned: 'removal given up',
  removed: 'removed',
};

export const stateWords = (state: string): string => STATES[state] ?? state;

export const colored = (state: string, text = stateWords(state)): string => {
  if (state === 'ready') return chalk.green(text);
  if (['failed', 'needs_check', 'removal_blocked'].includes(state)) {
    return chalk.red(text);
  }
  return text;
};

const FROM: Record<string, string> = {
  current: 'as it runs now',
  branch: 'branch',
  tag: 'tag',
  commit: 'commit',
  pull_request: 'pull request',
  artifact: 'image',
};

export const versionWords = ({ from, ref }: { from: string; ref: string }) =>
  [FROM[from] ?? from, ref].filter(Boolean).join(' ');

export const section = (title: string, lines: string[]): string[] =>
  lines.length ? ['', `   ${title}`, ...lines.map((l) => `     ${l}`)] : [];

/** With its zone and to the last digit: written back as it is read, it is the same one. */
export const exactly = (at: string) => at.replace(/\.000Z$/, 'Z');

export const aboutMinutes = (minutes: number): string =>
  `about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;

export const NOT_SEPARATED = () =>
  chalk.yellow(
    '   Nothing separates the networks of the copy and the original: each can reach the other.',
  );

/** What a refusal is about. */
export const placeOf = (r: {
  component: string;
  field?: string | null;
}): string => [chalk.bold(r.component), r.field].filter(Boolean).join(', ');
