import type { SettledChoice } from './data-choice.core';
import { loadsBackups } from './engines/engines.core';
import {
  DATA_ORIGINS,
  type ForeseenChoice,
  type Held,
  type NoBackups,
  type NoNewBackup,
  type OfferedBackup,
} from './real-data.core';
import { type CopyNote, noteOf } from '../../core/copy-notes.core';

/** What whoever asks may know of the backups of one part. */
export interface Offered {
  backups: OfferedBackup[];
  /** Null when a new one can be asked for. */
  whyNoNew: NoNewBackup | null;
}

const NOT_SUPPORTED = {
  code: 'not_supported',
  reason: 'Flui fills only PostgreSQL and MariaDB from a backup.',
} as const;
/** The same whether there are any or not: which of the two is not theirs to know. */
const NOT_ALLOWED = {
  code: 'not_allowed',
  reason:
    'You may not copy the data of this component, so its backups are not shown.',
} as const;
const NONE: NoBackups = {
  code: 'none',
  reason: 'There is no backup of it that can still be read.',
};

/** What one part can be filled from. Without `offered`, whoever asks may not copy it. */
export function offerOf(
  component: SettledChoice['component'],
  isAway: boolean,
  offered: Offered | undefined,
): Pick<
  ForeseenChoice,
  'origins' | 'backups' | 'moments' | 'noBackups' | 'newBackup'
> {
  if (!loadsBackups(component)) {
    return {
      origins: isAway ? [] : ['live'],
      backups: [],
      moments: false,
      noBackups: NOT_SUPPORTED,
      newBackup: { possible: false, ...NOT_SUPPORTED },
    };
  }
  const { backups, whyNoNew } = offered ?? {
    backups: [],
    whyNoNew: NOT_ALLOWED,
  };
  return {
    origins: DATA_ORIGINS.filter((o) => !isAway || o === 'backup'),
    backups,
    moments: backups.some((b) => b.moments),
    ...(backups.length ? {} : { noBackups: offered ? NONE : NOT_ALLOWED }),
    newBackup: whyNoNew ? { possible: false, ...whyNoNew } : { possible: true },
  };
}

const UNLESS_ASKED: Record<Held | 'data', string> = {
  data: 'starts empty unless you choose to copy it',
  messages: 'has no messages unless you choose to copy them',
  secrets: 'has no secrets of the original unless you choose to copy them',
  approximate:
    'starts without the files of the original unless you choose to copy them',
};

/** Why some of it starts empty. On another cluster what holds for several is said once. */
export function emptyNotes(
  choices: SettledChoice[],
  isAway: boolean,
): CopyNote[] {
  const empty = choices.filter((c) => c.use === 'empty');
  if (!isAway) {
    return empty.flatMap(({ component, because, holds }) =>
      because
        ? [
            noteOf(
              'starts_empty',
              `"${component.label}" ${UNLESS_ASKED[holds ?? 'data']}: ${because}.`,
            ),
          ]
        : [],
    );
  }
  const alike = new Map<string, string[]>();
  for (const { component, because } of empty) {
    const why = loadsBackups(component) ? because : '';
    if (why === undefined) continue;
    alike.set(why, [...(alike.get(why) ?? []), `"${component.label}"`]);
  }
  return [...alike].map(([why, names]) => {
    const isOne = names.length === 1;
    const them = isOne ? 'it' : 'them';
    const reason = why
      ? ` unless you choose to copy ${them}: ${why}`
      : ': to another cluster only PostgreSQL and MariaDB go, from a backup';
    return noteOf(
      'starts_empty',
      `${names.join(', ')} ${isOne ? 'starts' : 'start'} empty${reason}.`,
    );
  });
}
