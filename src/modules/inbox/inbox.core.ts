export const INBOX_KIND = {
  REQUEST: 'request',
  OPERATION: 'operation',
  JOB: 'job',
  ALERT: 'alert',
  SCALING: 'scaling',
  WORKSPACE: 'workspace',
  NOTICE: 'notice',
} as const;

export type InboxKind = (typeof INBOX_KIND)[keyof typeof INBOX_KIND];

export const INBOX_STATE = {
  WAITING: 'waiting',
  RUNNING: 'running',
  ATTENTION: 'attention',
  DONE: 'done',
  FAILED: 'failed',
  CLOSED: 'closed',
  INFO: 'info',
} as const;

export type InboxState = (typeof INBOX_STATE)[keyof typeof INBOX_STATE];

/** An item nobody answered in time is told apart when read; nothing has to rewrite it. */
export type ShownInboxState = InboxState | 'expired';

export type InboxTone = 'info' | 'success' | 'warning' | 'error';

/**
 * How far a thing has got. Between two events on the same episode the further
 * one stands, whichever arrives last, so a late or repeated event never puts a
 * finished thing back to waiting.
 */
export const INBOX_STAGE: Record<InboxState, number> = {
  waiting: 0,
  running: 1,
  attention: 2,
  info: 3,
  done: 3,
  failed: 3,
  closed: 3,
};

export const TITLE_MAX = 200;
export const BODY_MAX = 280;

const REQUEST_TOPIC = 'request:';

export const requestTopic = (proposalId: string): string =>
  `${REQUEST_TOPIC}${proposalId}`;

/** The request an item is about, when it is about one. */
export const requestIn = (topicKey: string): string | null =>
  topicKey.startsWith(REQUEST_TOPIC)
    ? uuidOrNull(topicKey.slice(REQUEST_TOPIC.length))
    : null;

export const INBOX_KEPT_DAYS = 90;
export const INBOX_MAX_PER_PERSON = 500;

/**
 * What an item is worth on a phone. `answer`: somebody waits for the person.
 * `problem`: something broke, or is about to. `minor`: only for who asked to
 * hear everything. `none`: never, it is in the Inbox and that is enough.
 */
export type InboxRing = 'answer' | 'problem' | 'minor' | 'none';

export function ringOf(
  note: Pick<InboxNote, 'state' | 'tone' | 'rings'>,
): InboxRing {
  if (note.rings) return note.rings;
  if (note.state === INBOX_STATE.WAITING) return 'answer';
  if (note.state === INBOX_STATE.RUNNING) return 'none';
  const wrong =
    note.state === INBOX_STATE.FAILED || note.state === INBOX_STATE.ATTENTION;
  return wrong && note.tone === 'error' ? 'problem' : 'minor';
}

/** What a source tells one person. `round` is when the episode began. */
/** Whoever has an item, and what it takes to read it. */
export type InboxHolder = Pick<InboxNote, 'recipientUserId' | 'needs'>;

export interface InboxNote {
  recipientUserId: string;
  topicKey: string;
  kind: InboxKind;
  state: InboxState;
  /** Set when two things in the same state still follow one another. */
  stage?: number;
  round: Date;
  /** When it happened, if it is written only later. */
  at?: Date;
  tone: InboxTone;
  title: string;
  body?: string | null;
  link?: string | null;
  linkLabel?: string | null;
  openUntil?: Date | null;
  applicationId?: string | null;
  projectId?: string | null;
  clusterId?: string | null;
  /** Installation-wide permissions, any of which lets it be read; empty means administrators only. */
  needs?: string[] | null;
  /** True when the person already knows: the item changes without asking to be read again. */
  quiet?: boolean;
  /** True when the same state again is no news: a job that fails every night is told once. */
  quietIfSame?: boolean;
  /** Left out, the state and the tone decide. */
  rings?: InboxRing;
  /** The kind of alert it is, as a person turns kinds on and off. */
  about?: string | null;
  /** What failed underneath, when one fault is told in several places. */
  foldKey?: string | null;
  /** Change an item that is there, never start one. */
  onlyIfThere?: boolean;
}

const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
const BEARER = /\b(bearer|basic)\s+[a-z0-9._~+/=-]{8,}/gi;
const SECRET_NAMES = [
  'pass(?:word|wd|phrase)?',
  'secret',
  'token',
  'credential',
  'api[_-]?key',
  'access[_-]?key',
  'private[_-]?key',
  'authorization',
  'cookie',
].join('|');
const SECRET_KEY = `["']?(?<![\\w.-])[\\w.-]*(?:${SECRET_NAMES})[\\w.-]*["']?`;
const NAMED_SECRET = new RegExp(
  `(${SECRET_KEY}\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;}]+)`,
  'gi',
);
const KEY_BLOCK = /-----BEGIN [^-]+-----[\s\S]*?(-----END [^-]+-----|$)/g;
const LONG_OPAQUE = /\b(?=[\w+=-]*\d)(?=[\w+=-]*[a-z])[\w+=-]{40,}/gi;

/**
 * An error in one short line. Errors quote what they were given, so anything
 * that looks like a secret goes, and of a long output only the start stays.
 */
export function oneLine(
  text: string | null | undefined,
  max: number = BODY_MAX,
): string | null {
  if (!text) return null;
  const line = text
    .slice(0, Math.max(2_000, max))
    .replace(KEY_BLOCK, '[hidden]')
    .replace(URL_CREDENTIALS, '$1[hidden]@')
    .replace(BEARER, '$1 [hidden]')
    .replace(NAMED_SECRET, '$1[hidden]')
    .replace(LONG_OPAQUE, '[hidden]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

export function shownState(
  item: { state: InboxState; openUntil: Date | null },
  now: Date = new Date(),
): ShownInboxState {
  if (item.state !== INBOX_STATE.WAITING || !item.openUntil) return item.state;
  return item.openUntil.getTime() <= now.getTime() ? 'expired' : item.state;
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function uuidOrNull(value: string | null | undefined): string | null {
  return value && UUID.test(value) ? value : null;
}

/** Only a path of this dashboard: an item never carries a person elsewhere. */
export function ownPath(link: string | null | undefined): string | null {
  if (!link || !/^\/(?![/\\])/.test(link)) return null;
  return link.length > 300 ? null : link;
}
