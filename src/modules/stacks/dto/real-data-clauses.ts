import { placeClause } from '../../action-cycle/copy-target.core';
import {
  type DataUse,
  type Held,
  NOT_RECOGNISED,
  momentLabel,
  riskOf,
  stopsOriginal,
} from '../data/real/real-data.core';
import { MOST_STOPPED_MINUTES } from '../data/real/original-stop.core';
import type { RecreateWithDataDto } from './stack-real-data.dto';
import { DataChoiceDto } from './data-choice.dto';

/** A word of an unchecked request, as it can be put in a question. */
export const quoted = (value: unknown): string | undefined =>
  typeof value === 'string' && value
    ? JSON.stringify(value.slice(0, 100))
    : undefined;

/** Put there by Flui: `takenAt`, null for a backup it does not know, and `isUnknown` for files it does not recognise. */
type SaidOfData = Partial<DataChoiceDto> & {
  takenAt?: string | null;
  isUnknown?: boolean;
};

const takenClause = (takenAt: SaidOfData['takenAt']) => {
  if (takenAt === null) return ', which Flui does not know';
  return takenAt ? ` of ${momentLabel(takenAt)}` : '';
};

const backupClause = ({ from, fresh, artifactId, at, takenAt }: SaidOfData) => {
  if (from !== 'backup') return '';
  if (fresh) return ' from a new backup of it';
  const id = quoted(artifactId);
  const which = id ? ` ${id}${takenClause(takenAt)}` : ', without saying which';
  return [
    ` from its backup${which}`,
    quoted(at) && ` as it was at ${quoted(at)}`,
  ]
    .filter(Boolean)
    .join('');
};

/** That the original stops meanwhile, for whoever approves it. */
const stopClause = (body: unknown): string | undefined => {
  if (!stopsOriginal(body)) return undefined;
  const { stopOriginal: minutes } = body as { stopOriginal?: unknown };
  const long = Number.isInteger(minutes)
    ? ` for about ${Number(minutes)} minutes`
    : '';
  return `stopping the applications of the original${long} while the last of it is copied, to start again after ${MOST_STOPPED_MINUTES} at the latest unless Flui itself stops, or an application that keeps files does not close, which is waited for up to an hour`;
};

/** Said of the whole request, whichever backup it is about. */
const uncheckedClause = (body: unknown): string | undefined =>
  (body as { uncheckedBackups?: unknown } | null | undefined)?.uncheckedBackups
    ? 'loading a backup even where nobody can tell whether it fits'
    : undefined;

const joined = (...parts: Array<string | undefined>): string | undefined =>
  parts.filter(Boolean).join(', ') || undefined;

/** Which data a request says it copies, and whether the original stops for it, for whoever approves it. Undefined when it says nothing of it. */
export const chosenDataClause = (body: unknown): string | undefined =>
  joined(choicesClause(body), uncheckedClause(body), stopClause(body));

function choicesClause(body: unknown): string | undefined {
  const { databases } = (body ?? {}) as { databases?: unknown };
  if (!Array.isArray(databases) || !databases.length) return undefined;
  const which = (use: DataUse) =>
    (databases as Array<Partial<DataChoiceDto> | null>)
      .flatMap((c) =>
        c?.use === use && quoted(c.component)
          ? [`${quoted(c.component)}${backupClause(c)}`]
          : [],
      )
      .join(', ');
  const empty = which('empty');
  const holding = (held: Held) =>
    (databases as Array<Partial<DataChoiceDto> | null>)
      .flatMap((c) =>
        c?.use === 'copy' && c.confirm === held
          ? (quoted(c.component) ?? [])
          : [],
      )
      .join(', ');
  const [messages, secrets, files] = [
    holding('messages'),
    holding('secrets'),
    holding('approximate'),
  ];
  const unknown = (databases as Array<SaidOfData | null>)
    .flatMap((c) =>
      c?.use === 'copy' && c.isUnknown === true
        ? (quoted(c.component) ?? [])
        : [],
    )
    .join(', ');
  const risk = (held: Held) => {
    const said = riskOf(held, stopsOriginal(body));
    return said ? `, ${said}` : '';
  };
  return [
    `copying the data of ${which('copy') || 'nothing'}`,
    messages && `the messages of ${messages} included${risk('messages')}`,
    secrets && `every secret in ${secrets} included${risk('secrets')}`,
    files && `the files of ${files} included${risk('approximate')}`,
    unknown && `the files of ${unknown} included, which ${NOT_RECOGNISED}`,
    empty && `with ${empty} empty`,
  ]
    .filter(Boolean)
    .join(', ');
}

/** The same for one asked the first time, where saying nothing leaves the choice to Flui. */
export const dataClause = (body: unknown): string =>
  joined(
    choicesClause(body) ??
      'copying all the data it can but that of Redis and Valkey, messages, secrets and files, as it is now: which data was not said',
    uncheckedClause(body),
    stopClause(body),
  );

/** For an instance, whose name does not say where it is. */
export const instanceDataClause = (body: unknown): string =>
  joined(placeClause(body), dataClause(body));

/** For a copy that stopped, where what was chosen the last time stands beside its name. */
export const dataAgainClause = (body: unknown): string =>
  joined(
    placeClause(body),
    choicesClause(body) ?? 'copying what was chosen the last time',
    uncheckedClause(body),
    stopClause(body),
  );

/** Read by the person who approves it, in place of what the action says of itself. */
export const AS_IT_IS = {
  asks: takesItAsItIs,
  consequence:
    'What people wrote in the databases of the original is copied as it is, names and addresses included, or with the keys that protect some of it. Whoever may use the copy can read it. Nothing is written in the original.',
};

/** Whether a person has to be told more than that data is copied: it stays as it is, its keys go too, or the original stops for it. */
export function takesItAsItIs(body: unknown): boolean {
  const asked = body as Partial<RecreateWithDataDto> | null | undefined;
  return (
    !!asked?.withoutAnonymization ||
    stopsOriginal(asked) ||
    (asked?.dataKeys ?? []).some((k) => k.use === 'original')
  );
}
