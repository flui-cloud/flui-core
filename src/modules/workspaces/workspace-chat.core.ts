import { isUUID } from 'class-validator';
import { AGENT_NAMES, AgentName } from './workspaces.core';

/** The program of `agent-chat/` that runs conversations inside a Workspace. */
export const CHAT_PROGRAM = 'agent-chat';
export const MESSAGE_MAX = 64 * 1024;

export const CHAT_STATE = {
  WORKING: 'working',
  /** It waits for an answer: a permission or a question. */
  ASKING: 'asking',
  IDLE: 'idle',
  /** Its program is not running. It starts again with the next message. */
  OFF: 'off',
} as const;

export type ChatState = (typeof CHAT_STATE)[keyof typeof CHAT_STATE];

const STATES = Object.values(CHAT_STATE);

export interface SeenChat {
  id: string;
  agent: AgentName;
  state: ChatState;
  /** Somebody had it open when it came to that state. */
  seen: boolean;
  /** Its last turn ended with something wrong. */
  failed: boolean;
  /** Its owner stopped its last turn. */
  stopped: boolean;
  at: string;
}

export interface Chat extends SeenChat {
  title: string | null;
  folder: string;
}

type Said = Record<string, unknown>;

const isSaid = (value: unknown): value is Said =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, most: number): string | undefined =>
  typeof value === 'string' ? value.slice(0, most) : undefined;
const list = (value: unknown, most: number): Said[] =>
  Array.isArray(value) ? value.slice(0, most).filter(isSaid) : [];
const oneOf = <T extends string>(value: unknown, of: readonly T[]) =>
  of.find((one) => one === value);
/** What is not there is left out, so a page sees a field only when it says something. */
const only = <T extends Said>(fields: T): T =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as T;

const CHOICE_KINDS = ['allow', 'always', 'deny'] as const;
const STEP_KINDS = [
  'command',
  'edit',
  'read',
  'web',
  'agent',
  'plan',
  'tool',
] as const;
const NOTE_CODES = ['sign-in', 'plan', 'error', 'broken'] as const;

const READ: Record<string, (event: Said) => Said> = {
  hello: (e) => ({
    agent: oneOf(e.agent, AGENT_NAMES),
    folder: text(e.folder, 4_096),
    title: text(e.title, 100),
  }),
  ready: () => ({}),
  missing: () => ({}),
  lost: () => ({}),
  cut: () => ({}),
  stopped: () => ({}),
  state: (e) => ({
    state: oneOf(e.state, STATES),
    failed: e.failed === true || undefined,
    stopped: e.stopped === true || undefined,
  }),
  you: (e) => ({
    text: text(e.text, MESSAGE_MAX),
    waits: e.waits === true || undefined,
  }),
  sent: () => ({}),
  unsent: () => ({}),
  grow: (e) => ({
    text: text(e.text, 210_000),
    whole: e.whole === true || undefined,
  }),
  text: (e) => ({ text: text(e.text, 210_000) }),
  step: (e) => ({
    kind: oneOf(e.kind, STEP_KINDS) ?? 'tool',
    title: text(e.title, 400),
    detail: text(e.detail, 8_000),
    output: text(e.output, 8_000),
    state: oneOf(e.state, ['running', 'done', 'failed']) ?? 'running',
  }),
  ask: (e) => ({
    kind: oneOf(e.kind, STEP_KINDS) ?? 'tool',
    title: text(e.title, 400),
    detail: text(e.detail, 50_000),
    left: Number.isSafeInteger(e.left) ? e.left : undefined,
    step: text(e.step, 200),
    choices: list(e.choices, 10).map((c) => ({
      id: text(c.id, 200) ?? '',
      label: text(c.label, 200) ?? '',
      kind: oneOf(c.kind, CHOICE_KINDS) ?? 'deny',
    })),
    questions: list(e.questions, 10).map((q) => ({
      id: text(q.id, 2_000) ?? '',
      text: text(q.text, 2_000) ?? '',
      many: q.many === true,
      other: q.other === true,
      options: list(q.options, 20).map((o) =>
        only({
          label: text(o.label, 500) ?? '',
          about: text(o.about, 1_000),
        }),
      ),
    })),
  }),
  answered: (e) => ({
    choice: text(e.choice, 200) ?? null,
    answers: isSaid(e.answers) ? answersOf(e.answers) : undefined,
  }),
  note: (e) => ({ text: text(e.text, 1_100), code: oneOf(e.code, NOTE_CODES) }),
};

/**
 * One thing a conversation said, or null. It comes from inside the Workspace,
 * where anything may be in its place, so it is written again from what is known.
 */
export function chatEventSaid(line: string): Said | null {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isSaid(event) || typeof event.type !== 'string') return null;
  if (!Object.prototype.hasOwnProperty.call(READ, event.type)) return null;
  return only({
    type: event.type,
    id: text(event.id, 200),
    n: Number.isSafeInteger(event.n) ? event.n : undefined,
    at: text(event.at, 40),
    ...READ[event.type](event),
  });
}

/** What a page may tell a conversation, written again before it goes in. */
export const TOLD = {
  say: (m: unknown): Said | null => {
    if (!isSaid(m) || !isUUID(m.id) || typeof m.text !== 'string') return null;
    if (!m.text.trim() || m.text.length > MESSAGE_MAX) return null;
    return { do: 'say', id: m.id, text: m.text };
  },
  answer: (m: unknown): Said | null => {
    if (!isSaid(m) || typeof m.id !== 'string' || m.id.length > 200)
      return null;
    return only({
      do: 'answer',
      id: m.id,
      choice: text(m.choice, 200),
      answers: isSaid(m.answers) ? answersOf(m.answers) : undefined,
    });
  },
  stop: (): Said => ({ do: 'stop' }),
  look: (on: unknown): Said => ({ do: 'look', on: on !== false }),
};

const answersOf = (answers: Said) =>
  Object.fromEntries(
    Object.entries(answers)
      .slice(0, 10)
      .map(([question, chosen]) => [
        question.slice(0, 2_000),
        (Array.isArray(chosen) ? chosen : [])
          .slice(0, 20)
          .filter((one): one is string => typeof one === 'string')
          .map((one) => one.slice(0, 4_000)),
      ]),
  );

/** Written inside the Workspace, where it may be anything. */
const dateOf = (value: unknown): string => {
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return new Date(Number.isNaN(at) ? 0 : at).toISOString();
};

export function chatsSaid(answer: string): Chat[] {
  return list(JSON.parse(answer), 50).flatMap((c) => {
    const agent = oneOf(c.agent, AGENT_NAMES);
    if (!isUUID(c.id) || !agent) return [];
    return [
      {
        id: c.id as string,
        agent,
        title: text(c.title, 100) ?? null,
        folder: text(c.folder, 4_096) ?? '/work',
        state: oneOf(c.state, STATES) ?? CHAT_STATE.OFF,
        seen: c.seen !== false,
        failed: c.failed === true,
        stopped: c.stopped === true,
        at: dateOf(c.updatedAt),
      },
    ];
  });
}

/**
 * Whether Claude Code may talk here while signed in with a Claude plan. Off
 * unless whoever runs the installation says so: Anthropic does not let products
 * made by others send requests through plans, and has not said whether this does.
 */
export const plansMayChat = (env = process.env): boolean =>
  env.WORKSPACE_CLAUDE_PLAN_CHAT?.trim().toLowerCase() === 'true';
