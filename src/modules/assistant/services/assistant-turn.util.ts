import type { AgentRunContext } from './assistant-agent.service';
import { ALL_TOOLS, toOpenAiTool } from '../../mcp/tools/tool-registry';
import { isOfferedToGuest } from '../../mcp/services/sandbox-tool-visibility';
import { isGuestAssistantTool } from './guest-assistant-tools';
import { READ_SURFACE_TOOL } from './surface-block.util';
import {
  AgentResult,
  AgentToolStep,
  DocLink,
  OperationPending,
  UiAction,
} from '../interfaces/agent';
import { AgentEmitter } from '../interfaces/agent-events';
import { ChatCompletionMessage, ChatTool } from '../interfaces/chat-completion';
import { RouteMessage } from './assistant-guard.service';
import { NAMED_AT, Names, hasTitle, titleOf } from './action-title';
import { cacheKey } from './tool-call.util';
import { PendingAction } from '../interfaces/agent';

export function emitSteps(
  emit: AgentEmitter | undefined,
  steps: AgentToolStep[],
  from: number,
): void {
  if (!emit) return;
  for (let i = from; i < steps.length; i++) {
    emit({ type: 'step', step: steps[i] });
  }
}

/** Pull any browser steps a tool returned this turn up to a typed top-level list. */
export function collectUiActions(steps: AgentToolStep[]): UiAction[] {
  const actions: UiAction[] = [];
  for (const s of steps) {
    const result = s.result as { uiAction?: UiAction } | undefined;
    if (result && typeof result === 'object' && result.uiAction) {
      actions.push(result.uiAction);
    }
  }
  return actions;
}

/**
 * Pull any async operation started this turn (a tool result carrying an operationId
 * that has NOT yet finished) up to a typed top-level list, so the UI can render a
 * non-blocking progress widget that polls it. Deterministic — keyed on the result
 * shape, never on the model's prose.
 */
export function collectOperationPending(
  steps: AgentToolStep[],
): OperationPending[] {
  const ops: OperationPending[] = [];
  const seen = new Set<string>();
  for (const s of steps) {
    const r = s.result as
      | { operationId?: string; done?: boolean; label?: string }
      | undefined;
    if (!r || typeof r !== 'object') continue;
    if (typeof r.operationId !== 'string' || !r.operationId) continue;
    if (r.done === true) continue;
    if (seen.has(r.operationId)) continue;
    seen.add(r.operationId);
    ops.push({
      operationId: r.operationId,
      label: r.label ?? s.name,
      name: s.name,
    });
  }
  return ops;
}

export function message(
  content: string,
  steps: AgentToolStep[],
  messages: ChatCompletionMessage[],
  docLinks?: DocLink[],
): AgentResult {
  return {
    type: 'message',
    content,
    uiActions: collectUiActions(steps),
    operationPending: collectOperationPending(steps),
    docLinks: docLinks?.length ? docLinks : undefined,
    steps,
    messages,
  };
}

export function chatTurns(
  conversation: ChatCompletionMessage[],
): RouteMessage[] {
  return conversation
    .filter(
      (m): m is ChatCompletionMessage & { content: string } =>
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.content === 'string' &&
        m.content.length > 0,
    )
    .map((m) => ({ role: m.role, content: m.content }));
}

export function lastUserText(turns: RouteMessage[]): string {
  return [...turns].reverse().find((m) => m.role === 'user')?.content ?? '';
}

/**
 * Tools the user is allowed to see, as OpenAI function schemas.
 *
 * Two questions, not one, and the second is the one this surface used to skip:
 * the scope says how much of the toolbox, the fence says which of it a guest
 * would actually be answered with. `/assistant/v1/chat` is not open to a
 * guest today, so nothing leaked — but the day it opens, one filtered list
 * and one unfiltered list is exactly the kind of second path the whole move
 * to a single tool registry was meant to remove. A guest is narrowed once more,
 * to the hand-picked read-only set in `guest-assistant-tools.ts`.
 */
export function toolsForUser(ctx: AgentRunContext): ChatTool[] {
  const tools = ALL_TOOLS.filter(
    (d) =>
      ctx.scopes.has(d.scope) &&
      (!ctx.isSandbox || (isOfferedToGuest(d) && isGuestAssistantTool(d.name))),
  ).map((d) => toOpenAiTool(d, ctx.isSandbox));
  // Not in ALL_TOOLS (see AgentRunContext.semanticSurface's own doc comment) —
  // offered only on a turn that actually carries a Surface, per vops's own
  // precedent: "a tool that always answers 'there is no surface' teaches a
  // model to stop asking".
  if (ctx.semanticSurface) {
    tools.push({
      type: 'function',
      function: {
        name: READ_SURFACE_TOOL,
        description:
          'The full Semantic Surface snapshot for what the user is looking at right now — everything the compact digest above may have omitted for length. Read-only, descriptive, never authoritative.',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
    });
  }
  return tools;
}

/** An application as the person it is shown to knows it. */
export interface NamedApplication {
  name?: string;
  catalogInstallId?: string;
}

/**
 * Resolve a human-readable label + a target groupKey for a pending action, so the
 * UI shows "Uninstall Immich" rather than a raw id, and collapses the several
 * components of one catalog install into a single confirmation. Best-effort: a
 * lookup that fails leaves the title without a name.
 */
export async function describePending(
  name: string,
  args: Record<string, unknown>,
  ctx: AgentRunContext,
  appId: string | undefined,
  app: NamedApplication | undefined,
): Promise<Pick<PendingAction, 'label' | 'groupKey' | 'told'>> {
  const told = Object.keys(args).filter(
    (key) => app?.name && appId && args[key] === appId,
  );
  if (name === 'app_uninstall' || name === 'app_delete') {
    const installId = app?.catalogInstallId;
    if (installId) {
      const install = await lookUp<{ displayName?: string }>(
        ctx,
        `/catalog/installs/${encodeURIComponent(installId)}`,
      );
      return {
        label: `Uninstall ${install?.displayName ?? app.name ?? 'an application'}`,
        groupKey: `install:${installId}`,
        told,
      };
    }
    return {
      label: `Delete ${app?.name ?? 'an application'}`,
      groupKey: appId ? `app:${appId}` : cacheKey(name, args),
      told,
    };
  }
  const names = hasTitle(name) ? await namesIn(args, ctx) : {};
  return {
    label: titleOf(name, app?.name, args, names),
    // One yes covers one call: two that differ are two things to read.
    groupKey: cacheKey(name, args),
    told: [...told, ...Object.keys(names)],
  };
}

async function namesIn(
  args: Record<string, unknown>,
  ctx: AgentRunContext,
): Promise<Names> {
  const names: Names = {};
  for (const key of Object.keys(NAMED_AT) as (keyof Names)[]) {
    const id = args[key];
    if (typeof id !== 'string') continue;
    const path = `${NAMED_AT[key]}/${encodeURIComponent(id)}`;
    const name = (await lookUp<{ name?: string }>(ctx, path))?.name;
    if (name) names[key] = name;
  }
  return names;
}

const lookUp = <T>(ctx: AgentRunContext, path: string) =>
  ctx.api.get<T>(path).catch(() => undefined);
