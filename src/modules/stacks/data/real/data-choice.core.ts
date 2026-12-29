/* eslint-disable sonarjs/regex-complexity --
   A form that is recognised is one expression, so what it lets through can be
   read in one place; the specs try each of them. */
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../../core/stack-snapshot.core';
import { DataKey, dataKeysOf } from '../../core/data-keys.core';
import { dataOf } from '../instance-data.core';
import {
  copiedIn,
  copiedOnlyStopped,
  emptyBecause,
  heldBy,
  loadsBackups,
  whyNeverCopied,
} from './engines/engines.core';
import {
  DATA_ORIGINS,
  DATA_USES,
  DataChoice,
  Held,
  RecordedChoice,
} from './real-data.core';

export interface SettledChoice
  extends Omit<RecordedChoice, 'component' | 'confirm'> {
  component: SnapshotComponent;
  /** Why it starts empty unless somebody asks for its data. */
  because?: string;
  /** What has to be said to copy it. */
  holds?: Held;
}

type Parts = Pick<StackSnapshot, 'components'>;

const OF_ANOTHER_MOMENT =
  'other data comes from a backup, and what this one holds now may not match it';

/**
 * Of every part whose data can be copied: whether it is, as it was asked or as
 * it is left to Flui, which puts nothing of now beside what is of a backup.
 */
export const settledIn = (
  snapshot: Parts,
  asked: readonly RecordedChoice[] = [],
): SettledChoice[] => {
  const isPast = asked.some((c) => c.from === 'backup');
  return copiedIn(snapshot).map((component) => {
    const because =
      emptyBecause(component) ?? (isPast ? OF_ANOTHER_MOMENT : undefined);
    const holds = heldBy(component);
    const { use, from, fresh, artifactId, at }: Partial<DataChoice> =
      asked.find((c) => c.component === component.label) ?? {};
    return {
      component,
      use: use ?? (because ? 'empty' : 'copy'),
      ...(from ? { from } : {}),
      ...(fresh ? { fresh } : {}),
      ...(artifactId ? { artifactId } : {}),
      ...(at ? { at } : {}),
      ...(because ? { because } : {}),
      ...(holds ? { holds } : {}),
    };
  });
};

/** The parts whose data is copied. */
export const takenIn = (
  snapshot: Parts,
  asked?: readonly DataChoice[],
): SnapshotComponent[] =>
  settledIn(snapshot, asked).flatMap((c) =>
    c.use === 'copy' ? [c.component] : [],
  );

/**
 * A choice as it was recorded. Of what it does not name nobody was asked: Flui
 * could not copy it then, so it starts empty. Without one it is left to Flui.
 */
export const asRecorded = (
  snapshot: Parts,
  recorded: readonly RecordedChoice[] | undefined,
): RecordedChoice[] | undefined =>
  recorded &&
  copiedIn(snapshot).map(
    ({ label }): RecordedChoice =>
      recorded.find((c) => c.component === label) ?? {
        component: label,
        use: 'empty',
      },
  );

export const ONLY_BACKUPS_TRAVEL =
  'The copy is on another cluster than the original, and there its data comes from a backup only. Choose one of its backups, ask for a new one, or let it start empty.';

/**
 * What is asked of a copy on another cluster, where what is left out comes from
 * the last backup when Flui can load one, and starts empty otherwise.
 */
export const fromAway = (
  snapshot: Parts,
  asked: readonly DataChoice[] = [],
): DataChoice[] => [
  ...asked,
  ...copiedIn(snapshot)
    .filter(({ label }) => !asked.some((c) => c.component === label))
    .map(
      (c): DataChoice =>
        loadsBackups(c)
          ? { component: c.label, use: 'copy', from: 'backup' }
          : { component: c.label, use: 'empty' },
    ),
];

/** The choice that leaves nothing out. */
export const allOf = (snapshot: Parts): DataChoice[] =>
  copiedIn(snapshot).map(({ label }) => ({ component: label, use: 'copy' }));

/** With a zone, or the same words would be another moment on another machine. */
const MOMENT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

/** A day that is in no calendar is read as one of the next month. */
const isMoment = (at: string): boolean => {
  const day = new Date(`${at.slice(0, 10)}T00:00:00Z`);
  return (
    MOMENT.test(at) &&
    !Number.isNaN(Date.parse(at)) &&
    day.toISOString().startsWith(at.slice(0, 10))
  );
};

/** Empty is said too: it is a value that got lost on the way, never one left out. */
const isSaid = (value: unknown): boolean =>
  value !== undefined && value !== null;

/** What is wrong with where its data is to come from. */
function whyNotFrom(
  { component, use, from, fresh, artifactId, at }: DataChoice,
  known: SnapshotComponent,
): string | null {
  if (isSaid(from) && !DATA_ORIGINS.includes(from)) {
    return `"${component}" can be copied from ${DATA_ORIGINS.join(' or ')}, not "${from}".`;
  }
  if (from && use === 'empty') {
    return `"${component}" starts empty, so its data comes from nowhere. Leave out \`from\`, or copy it.`;
  }
  if (from !== 'backup') {
    return fresh || isSaid(artifactId) || isSaid(at)
      ? `A backup or a moment is chosen for "${component}", whose data is not copied from a backup. Say \`from: backup\`, or leave them out.`
      : null;
  }
  if (!loadsBackups(known)) {
    return `Flui cannot fill "${component}" from a backup: it does that for PostgreSQL and MariaDB. Copy it as it is now, or let it start empty.`;
  }
  if (fresh && (isSaid(artifactId) || isSaid(at))) {
    return `"${component}" is copied from a new backup or from one that is there, not both. Leave out \`fresh\`, or \`artifactId\` and \`at\`.`;
  }
  if (artifactId === '') {
    return `It does not say which backup "${component}" is copied from. Give its id, or leave out \`artifactId\` in a plan to have the last one.`;
  }
  if (isSaid(at) && !isMoment(at)) {
    return `"${at}" is not a moment Flui can read. Write it with its zone, as 2026-12-20T10:00:00Z.`;
  }
  return null;
}

/** What was said to be known of data that has nothing of the kind, or that is not copied. */
function whyNotConfirmed(
  { component, use, confirm }: DataChoice,
  known: SnapshotComponent,
): string | null {
  if (!confirm) return null;
  if (!heldBy(known)) {
    return confirm === 'approximate'
      ? `The data of "${component}" is copied as it is at one moment, not approximately: say only whether it is copied.`
      : `"${component}" has no ${confirm} to copy: say only whether its data is copied.`;
  }
  return use === 'empty'
    ? `"${component}" starts empty, so there is nothing to confirm. Leave out \`confirm\`, or copy it.`
    : null;
}

/** What is wrong with what was asked; null when nothing is. */
export function whyNoChoice(
  snapshot: Parts,
  asked: readonly DataChoice[] = [],
): string | null {
  const parts = copiedIn(snapshot);
  const known = parts.map((c) => c.label);
  const seen = new Set<string>();
  for (const choice of asked) {
    const { component, use } = choice;
    if (!DATA_USES.includes(use)) {
      return `"${component}" can be ${DATA_USES.join(' or ')}, not "${use}".`;
    }
    if (seen.has(component)) return `"${component}" is chosen twice.`;
    seen.add(component);
    const part = parts.find((c) => c.label === component);
    if (part) {
      const wrong = whyNotFrom(choice, part) ?? whyNotConfirmed(choice, part);
      if (wrong) return wrong;
      continue;
    }
    const there = snapshot.components.find((c) => c.label === component);
    const why = there && whyNeverCopied(there);
    const because = why ? ` ${why}` : '';
    const wrong = there
      ? `The data of "${component}" cannot be copied, so there is nothing to choose for it.${because}`
      : `There is no "${component}" in this stack.`;
    return `${wrong} What can be chosen: ${known.map((k) => `"${k}"`).join(', ')}.`;
  }
  return null;
}

/**
 * Why a choice cannot be taken as it is sent: what it leaves out may be
 * something whoever sends it was never shown. None at all is left to Flui.
 */
export function whyNotWhole(
  snapshot: Parts,
  asked: readonly DataChoice[] = [],
): string | null {
  if (!asked.length) return null;
  const left = copiedIn(snapshot)
    .filter(({ label }) => !asked.some((c) => c.component === label))
    .map(({ label }) => `"${label}"`);
  if (left.length) {
    return `Nothing is said of ${left.join(', ')}, whose data can be copied too. Look again at what would be copied, then say of each component whether it is.`;
  }
  return whyNoneNamed(asked);
}

/** A newer one may have been taken since the plan was shown. */
export function whyNoneNamed(
  asked: readonly Pick<
    DataChoice,
    'component' | 'from' | 'fresh' | 'artifactId'
  >[],
): string | null {
  const open = asked.find(
    (c) => c.from === 'backup' && !c.fresh && !c.artifactId,
  );
  return open
    ? `It is not said which backup "${open.component}" is filled from. Look again at what would be copied, then send the one it shows.`
    : null;
}

const BRINGS: Record<Held, string> = {
  messages:
    'brings along its messages, and the copy may do again the work that waits in them: send email, charge people, call other services',
  secrets:
    'brings along every secret kept in it, which whoever may use the copy can then read',
  approximate:
    'takes its files while it goes on using them: they are not all of the same moment, and may not match what its database says',
};

/** Why it is not enough to say that its data is copied: it has to be said of what. */
export function whyNotSaid(
  snapshot: Parts,
  asked: readonly DataChoice[] = [],
  { stopped = false } = {},
): string | null {
  for (const { component, use, holds } of settledIn(snapshot, asked)) {
    if (use !== 'copy') continue;
    if (!stopped && copiedOnlyStopped(component)) {
      return `Flui does not know what the files of "${component.label}" are, so it copies them only with the original stopped. Say that it may be, with \`stopOriginal\` and the minutes of the plan, or let them start empty.`;
    }
    if (!holds) continue;
    // Taken with the original stopped, they are of one moment.
    if (stopped && holds === 'approximate') continue;
    const { label } = component;
    if (asked.find((c) => c.component === label)?.confirm === holds) continue;
    return `Copying "${label}" ${BRINGS[holds]}. Send \`confirm: "${holds}"\` with its choice to say that you know.`;
  }
  return null;
}

/** The keys of data that is copied. One of data that all starts empty protects nothing there. */
export function keysOfTaken(
  snapshot: StackSnapshot,
  taken: readonly SnapshotComponent[],
): DataKey[] {
  const known = copiedIn(snapshot);
  return dataKeysOf(snapshot).filter((key) => {
    const component = snapshot.components.find(
      (c) => c.applicationId === key.applicationId,
    );
    const data = dataOf(component, snapshot);
    return (
      !data.some((c) => known.includes(c)) ||
      data.some((c) => taken.includes(c))
    );
  });
}
