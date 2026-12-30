import type { ActorKind } from '../../auth/utils/actor-context';
import type { ToldOfRequest } from '../action-risks.core';
import { shownChoices } from './shown-choices.core';

export const COMMAND_STATUS = {
  AUTHORIZED: 'AUTHORIZED',
  RUNNING: 'RUNNING',
  OBSERVING: 'OBSERVING',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  BLOCKED: 'BLOCKED',
  UNCERTAIN: 'UNCERTAIN',
} as const;

export type CommandStatus =
  (typeof COMMAND_STATUS)[keyof typeof COMMAND_STATUS];

const TERMINAL: ReadonlySet<CommandStatus> = new Set([
  COMMAND_STATUS.SUCCEEDED,
  COMMAND_STATUS.FAILED,
  COMMAND_STATUS.BLOCKED,
]);

/** Uncertain is not terminal: a check, or a person, still has to settle it. */
export function isTerminal(status: CommandStatus): boolean {
  return TERMINAL.has(status);
}

/** An approval nobody could start in this time asks again. */
export const CONSENT_TTL_MS = 15 * 60_000;

/** A "no" to one exact call stands this long; after it the same call may ask again. */
export const DENIAL_STANDS_MS = 24 * 60 * 60_000;

/** How long the answer of a finished command can still be handed to the client that asked for it. */
export const RESULT_KEPT_MS = 24 * 60 * 60_000;

export const LEASE_MS = 60_000;
export const HEARTBEAT_MS = 20_000;
export const SWEEP_EVERY_MS = 5_000;

export const COMMAND_CODE = {
  RUNNING: 'ACTION_COMMAND_RUNNING',
  FAILED: 'ACTION_COMMAND_FAILED',
  UNCERTAIN: 'ACTION_COMMAND_UNCERTAIN',
  KEY_REUSED: 'OPERATION_KEY_REUSED',
  ALREADY_DECIDED: 'ACTION_ALREADY_DECIDED',
  NAME_REQUIRED: 'ACTION_NAME_REQUIRED',
} as const;

export const BLOCKED_REASON = {
  CONSENT_EXPIRED: 'consent_expired',
  REQUESTER_GONE: 'requester_gone',
  NOT_ALLOWED: 'not_allowed',
  TARGET_GONE: 'target_gone',
  TARGET_CHANGED: 'target_changed',
  STOPPED: 'stopped',
  UNSUPPORTED: 'unsupported',
} as const;

/**
 * What an error says about the change it interrupted, on its body: `none` when
 * nothing was changed, `partly` when some of it stays behind.
 */
export const EFFECT = { NONE: 'none', PARTLY: 'partly' } as const;

export type BlockedReason =
  (typeof BLOCKED_REASON)[keyof typeof BLOCKED_REASON];

/** Chosen by the client so that a retry is recognised as the same operation. */
export const OPERATION_KEY_HEADER = 'idempotency-key';
export const OPERATION_KEY_MAX = 200;

export function operationKeyOf(
  headers: Record<string, unknown> | undefined,
): string | undefined {
  const raw = headers?.[OPERATION_KEY_HEADER];
  const value = (Array.isArray(raw) ? raw[0] : raw) as unknown;
  if (typeof value !== 'string') return undefined;
  return value.trim() || undefined;
}

/** What Flui keeps to carry a command out: values already checked against the route's own types. */
export interface CommandArguments {
  params: Record<string, string>;
  query: Record<string, unknown>;
  body: unknown;
}

/** Who asked, without anything that could authenticate them. */
export interface CommandRequester {
  userId: string;
  keyId?: string;
  keyName?: string;
  kind: ActorKind;
  /** The provider's roles and scopes the credential carried: a ceiling, applied again when the command runs. */
  roles: Record<string, Record<string, string>>;
  scopes?: string[];
  /** Beside who asked because every request has this, and nobody is given it whole. */
  told?: ToldOfRequest;
}

export interface CommandTarget {
  type: string;
  id: string;
  name?: string;
  clusterId?: string;
  clusterName?: string;
  projectId?: string;
  projectName?: string;
  /** What must still be true when the command starts, by a name a person can read. */
  version?: Record<string, string | number | boolean | null>;
  /** What else goes with it, by id: a yes to this much is not one to more, nor to less. */
  taken?: string[];
}

/** Where a resource is counts as much as which one it is. */
export function movedSince(
  asked: CommandTarget | null | undefined,
  now: CommandTarget | null | undefined,
): string | undefined {
  if (!asked) return undefined;
  if ((asked.clusterId ?? null) !== (now?.clusterId ?? null)) {
    return 'the resource moved to another cluster';
  }
  if ((asked.projectId ?? null) !== (now?.projectId ?? null)) {
    return 'the resource moved to another project';
  }
  return undefined;
}

export function sameTaken(
  a: CommandTarget | null | undefined,
  b: CommandTarget | null | undefined,
): boolean {
  const [one, other] = [a?.taken ?? [], b?.taken ?? []];
  return one.length === other.length && one.every((id, i) => id === other[i]);
}

/** The first thing about the target that is not as it was when the person was asked. */
export function changedSince(
  asked: CommandTarget | null | undefined,
  now: CommandTarget | null | undefined,
): string | undefined {
  if (!asked) return undefined;
  if (!now) return 'the resource is no longer there';
  if (asked.id !== now.id) return 'the resource was replaced by another one';
  const moved = movedSince(asked, now);
  if (moved) return moved;
  if (!sameTaken(asked, now)) return 'what goes with it is not the same';
  for (const [field, value] of Object.entries(asked.version ?? {})) {
    const current = now.version?.[field] ?? null;
    if ((value ?? null) !== current) {
      return `${field} was ${value ?? 'not set'} and is now ${current ?? 'not set'}`;
    }
  }
  return undefined;
}

export interface ShownParameter {
  name: string;
  value: string;
  /** Where it was sent. Left out on the line that counts what is not shown, and on a request stored before this was. */
  in?: 'query' | 'body';
  /** Written by Flui for one item of a list the route reads. No name whoever asks picks looks like one. */
  choice?: true;
}

const SECRET_NAME = new RegExp(
  [
    'pass(word|phrase)?',
    'secret',
    'token',
    'credential',
    'private',
    'api[-_]?key',
    'access[-_]?key',
    'webhook',
    'heartbeat',
    'authorization',
    'cookie',
  ].join('|'),
  'i',
);
const NAMES_ONLY =
  /^(env|envoverrides|environment|userinputs|inputs|values|secrets|variables|configfiles|sourceconfig|yaml|manifest|spec|command|startcommand|args|labels|metadata)$/i;
/** The parts of a source that say what will run, and hold nothing private. */
const SOURCE_SHOWN = [
  'imageRef',
  'branch',
  'commitSha',
  'chartName',
  'chartVersion',
];
const MAX_SHOWN = 160;
const MAX_CHOICE = 400;
const MAX_PARAMETERS = 24;

/**
 * The arguments of a request as the person deciding may read them. Free-form
 * maps are where passwords travel, so they show their names and never a value.
 */
export function shownParameters(args: {
  query?: unknown;
  body?: unknown;
}): ShownParameter[] {
  const out: ShownParameter[] = [];
  const choices: ShownParameter[] = [];
  let from: ShownParameter['in'];
  const add = (name: string, value: string): void => {
    out.push({ name, value: cut(value), in: from });
  };
  const fieldOf = (name: string, value: unknown): string => {
    if (SECRET_NAME.test(name)) return 'hidden';
    return NAMES_ONLY.test(name) || (value && typeof value === 'object')
      ? namesIn(value)
      : scalar(value);
  };
  const walk = (name: string, value: unknown, depth: number): void => {
    if (value === undefined) return;
    const leaf = name.split('.').at(-1) ?? name;
    if (SECRET_NAME.test(leaf)) return add(name, 'hidden');
    if (/^sourceconfig$/i.test(leaf) && value && typeof value === 'object') {
      for (const part of SOURCE_SHOWN) {
        const shown = (value as Record<string, unknown>)[part];
        if (typeof shown === 'string') add(`${name}.${part}`, scalar(shown));
      }
    }
    if (NAMES_ONLY.test(leaf)) return add(name, namesIn(value));
    if (value === null) return add(name, 'none');
    if (typeof value !== 'object') return add(name, scalar(value));
    if (Array.isArray(value)) {
      const scalars = value.every((v) => v === null || typeof v !== 'object');
      return add(
        name,
        scalars
          ? value.map(scalar).join(', ') || 'empty'
          : `${value.length} item${value.length === 1 ? '' : 's'}`,
      );
    }
    if (depth >= 2) return add(name, namesIn(value));
    for (const [key, inner] of Object.entries(value)) {
      walk(`${name}.${key}`, inner, depth + 1);
    }
  };
  for (const where of ['query', 'body'] as const) {
    const source = args[where];
    if (!source || typeof source !== 'object') continue;
    from = where;
    for (const [key, value] of Object.entries(source)) {
      const each =
        where === 'body' && shownChoices(key, value, fieldOf, source);
      if (each) {
        choices.push(
          ...each.map(({ name, value: said }) => ({
            name: cut(name.replace(/\s+/g, ' ')),
            value: cut(said, MAX_CHOICE),
            in: where,
            choice: true as const,
          })),
        );
      } else {
        walk(key, value, 0);
      }
    }
  }
  return [...upToMost(out), ...choices];
}

function cut(value: string, most = MAX_SHOWN): string {
  const left = value.length - most;
  return left > 0
    ? `${value.slice(0, most)}… (${left} more characters)`
    : value;
}

function upToMost(all: ShownParameter[]): ShownParameter[] {
  if (all.length <= MAX_PARAMETERS) return all;
  const shown = all.slice(0, MAX_PARAMETERS - 1);
  return [
    ...shown,
    {
      name: 'more',
      value: `${all.length - shown.length} more, not shown here`,
    },
  ];
}

function scalar(value: unknown): string {
  if (typeof value !== 'string') return String(value);
  const text = value.replace(/\s+/g, ' ');
  return /:\/\//.test(text) ? addressIn(text) : text;
}

/** An address can carry a password or a token before the host and after it. */
function addressIn(text: string): string {
  try {
    const url = new URL(text.trim());
    const more = url.pathname.length > 1 || url.search || url.hash;
    return `${url.protocol}//${url.host}${more ? '/…' : ''}`;
  } catch {
    return 'an address, not shown';
  }
}

function namesIn(value: unknown): string {
  if (typeof value === 'string') {
    const lines = value.split('\n').length;
    return `${lines} line${lines === 1 ? '' : 's'}, not shown`;
  }
  if (Array.isArray(value)) {
    if (value.length && value.every((v) => typeof v === 'string')) {
      return `${value.length} part${value.length === 1 ? '' : 's'}, not shown`;
    }
    const names = value.map((v) => {
      const item = v as { key?: unknown; name?: unknown; path?: unknown };
      const label = item?.key ?? item?.name ?? item?.path;
      return typeof label === 'string' ? label : 'item';
    });
    return names.length ? `${names.join(', ')} (values hidden)` : 'empty';
  }
  if (value && typeof value === 'object') {
    const names = Object.keys(value);
    return names.length ? `${names.join(', ')} (values hidden)` : 'empty';
  }
  return 'hidden';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The operation a route's answer says it started, in each spelling the API uses. */
export function operationIdIn(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const r = result as Record<string, unknown>;
  const nested = r.operation as Record<string, unknown> | null | undefined;
  const candidates = [
    r.operationId,
    r.operation_id,
    nested?.id,
    r.operationType ? r.id : undefined,
  ];
  return candidates.find(
    (c): c is string => typeof c === 'string' && UUID.test(c),
  );
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** What the API says about an approved call it is not going to run again for this client. */
export interface CommandAnswer {
  code: string;
  proposalId: string;
  sentence: string;
  message: string;
  status?: string;
  reason?: string;
  operationId?: string;
  decideUrl?: string;
}

const ANSWERS: ReadonlySet<string> = new Set([
  COMMAND_CODE.RUNNING,
  COMMAND_CODE.FAILED,
  COMMAND_CODE.UNCERTAIN,
]);

/** Fail-closed, like the reader of a pending request: anything else on the body is left behind. */
export function readCommandAnswer(body: unknown): CommandAnswer | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as Record<string, unknown>;
  const text = (key: string): string | undefined =>
    typeof b[key] === 'string' ? b[key] : undefined;
  const code = text('code');
  const proposalId = text('proposalId');
  if (!code || !ANSWERS.has(code) || !proposalId) return undefined;
  return {
    code,
    proposalId,
    sentence: text('sentence') ?? '',
    message: text('message') ?? '',
    status: text('commandStatus'),
    reason: text('commandReason'),
    operationId: text('operationId'),
    decideUrl: text('decideUrl'),
  };
}
