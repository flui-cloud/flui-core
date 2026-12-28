import { AgentResult, PendingAction } from '../interfaces/agent';
import { ChatCompletionMessage } from '../interfaces/chat-completion';

type Shown = Pick<
  AgentResult,
  'steps' | 'uiActions' | 'operationPending' | 'docLinks'
>;

/** A message as it is kept: what the model reads, plus what the screen draws with it. */
export type KeptMessage = ChatCompletionMessage & Partial<Shown>;

export interface ConversationState {
  messages: KeptMessage[];
  pending?: { messages: ChatCompletionMessage[]; actions: PendingAction[] };
}

export const TITLE_CHARS = 60;
export const MAX_STATE_CHARS = 1024 * 1024;

export const EMPTY_STATE: ConversationState = { messages: [] };

export function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > TITLE_CHARS
    ? `${line.slice(0, TITLE_CHARS - 1).trimEnd()}…`
    : line || 'New chat';
}

/** What goes back to the model: never the raw output of a tool kept for the screen. */
export function forModel(messages: KeptMessage[]): ChatCompletionMessage[] {
  return messages.map((m) => ({
    role: m.role,
    content: m.content ?? null,
    ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
    ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
    ...(m.name ? { name: m.name } : {}),
  }));
}

export function afterTurn(
  before: ConversationState,
  result: AgentResult,
): ConversationState {
  if (result.type !== 'message') {
    return {
      messages: before.messages,
      pending: {
        messages: result.messages ?? [],
        actions: result.pending ?? [],
      },
    };
  }
  const messages: KeptMessage[] = (result.messages ?? []).map((m, i) => ({
    ...forModel([m])[0],
    ...shownIn(before.messages[i]),
  }));
  let last = messages.length - 1;
  while (
    last >= 0 &&
    !(messages[last].role === 'assistant' && messages[last].content)
  )
    last--;
  if (last >= 0) messages[last] = { ...messages[last], ...shownIn(result) };
  return { messages };
}

/** The oldest tool outputs go first: they are only there to be looked at again. */
export function fitted(
  state: ConversationState,
  max = MAX_STATE_CHARS,
): ConversationState {
  let size = JSON.stringify(state).length;
  if (size <= max) return state;
  const messages = state.messages.map((m) => ({ ...m }));
  for (const message of messages) {
    if (size <= max) break;
    if (!message.steps) continue;
    const before = JSON.stringify(message).length;
    message.steps = message.steps.map(({ result: _result, ...step }) => step);
    size -= before - JSON.stringify(message).length;
  }
  return { ...state, messages };
}

function shownIn(from: Partial<Shown> | undefined): Partial<Shown> {
  if (!from) return {};
  const shown: Partial<Shown> = {};
  if (from.steps?.length) shown.steps = from.steps;
  if (from.uiActions?.length) shown.uiActions = from.uiActions;
  if (from.operationPending?.length) {
    shown.operationPending = from.operationPending;
  }
  if (from.docLinks?.length) shown.docLinks = from.docLinks;
  return shown;
}
