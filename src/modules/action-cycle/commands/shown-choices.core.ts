import {
  HELD,
  type Held,
  NOT_RECOGNISED,
  momentLabel,
  riskOf,
  stopsOriginal,
} from '../../stacks/data/real/real-data.core';
import type { ShownParameter } from './command.core';

type Choice = Record<string, unknown>;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

/** Whoever asks writes `at`, so it may be no date at all. */
const moment = (at: string): string =>
  Number.isNaN(Date.parse(at))
    ? at
    : momentLabel(at).replace(/:00 UTC$/, ' UTC');

/** `takenAt` and `isUnknown` are put there by Flui: null for a backup it does not know. */
function backupOf({ fresh, artifactId, takenAt, at }: Choice): string {
  if (fresh) return 'a new backup of it';
  const id = text(artifactId);
  if (!id) return 'its backup, without saying which';
  const taken = text(takenAt);
  const which = taken
    ? `its backup of ${moment(taken)} (${id.slice(0, 8)})`
    : `backup ${id}, which Flui does not know`;
  if (!at) return which;
  const then = text(at);
  return `${which}, as it was at ${then ? moment(then) : 'an unknown moment'}`;
}

const ALONG: Record<Held, string> = {
  messages: 'its messages included',
  secrets: 'every secret in it included',
  approximate: 'its files included',
};

function dataSaid(choice: Choice, body: unknown): string | undefined {
  if (choice.use === 'empty') return 'starts empty';
  if (choice.use !== 'copy') return undefined;
  const from =
    choice.from === 'backup'
      ? `copied from ${backupOf(choice)}`
      : 'copied as it is now';
  if (choice.isUnknown === true) {
    return `${from}, its files included, which ${NOT_RECOGNISED}`;
  }
  const held = HELD.find((h) => h === choice.confirm);
  if (!held) return from;
  return [from, ALONG[held], riskOf(held, stopsOriginal(body))]
    .filter(Boolean)
    .join(', ');
}

const KEYS: Record<string, string> = {
  new: 'a new key: what the original one encrypted can no longer be read',
  reencrypt: 'the data is written again with a new key',
  original: 'the key of the original is given to the copy',
};

interface ShownList {
  /** What names one item, in order. */
  named: readonly string[];
  said: (choice: Choice, body: unknown) => string | undefined;
  /** What `said` tells already. */
  told: readonly string[];
}

/** The lists somebody says yes to item by item: a count of them would hide what is agreed to. */
const LISTS: Readonly<Record<string, ShownList>> = {
  databases: {
    named: ['component'],
    said: dataSaid,
    told: [
      'use',
      'from',
      'fresh',
      'artifactId',
      'takenAt',
      'at',
      'confirm',
      'isUnknown',
    ],
  },
  dataKeys: {
    named: ['component', 'name'],
    said: ({ use }) => KEYS[text(use) ?? ''],
    told: ['use'],
  },
};

/** What the routes accept at most, so that nothing they accept is left out. */
export const MOST_CHOICES = 100;

/**
 * One line for each item of such a list, or nothing when `name` is not one.
 * `rest` says what else an item holds, by the rules of any other argument.
 */
export function shownChoices(
  name: string,
  value: unknown,
  rest: (field: string, value: unknown) => string,
  body?: unknown,
): ShownParameter[] | undefined {
  const list = Object.keys(LISTS).includes(name) ? LISTS[name] : undefined;
  if (!list || !Array.isArray(value) || !value.length) return undefined;
  const lines = value.slice(0, MOST_CHOICES).map((item: unknown, i) => {
    const choice = (item && typeof item === 'object' ? item : {}) as Choice;
    const names = list.named.map((field) => text(choice[field]));
    const known = names.every(Boolean);
    const others = Object.entries(choice)
      .filter(
        ([field, v]) =>
          v !== undefined &&
          !list.told.includes(field) &&
          !(known && list.named.includes(field)),
      )
      .map(([field, v]) => `${field}: ${rest(field, v)}`);
    const said = list.said(choice, body) ?? 'no choice Flui knows';
    return {
      name: `${name}.${known ? names.join('.') : `item ${i + 1}`}`,
      value: [said, ...others].join('; '),
    };
  });
  const left = value.length - lines.length;
  return left > 0
    ? [...lines, { name, value: `${left} more, not shown here` }]
    : lines;
}
