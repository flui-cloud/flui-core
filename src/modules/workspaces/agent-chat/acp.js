'use strict';
const { rpc } = require('./lines.js');

const PROGRAMS = {
  opencode: () => ['opencode', ['acp']],
  vibe: ({ HOME }) => [`${HOME}/.local/share/mistral-vibe/bin/vibe-acp`, []],
};
const KINDS = {
  execute: 'command',
  edit: 'edit',
  delete: 'edit',
  move: 'edit',
  read: 'read',
  search: 'read',
  fetch: 'web',
};
const SIGN_IN = /auth|api key|sign in|log ?in|credential|unauthorized|401/i;

const written = (content) =>
  (Array.isArray(content) ? content : [])
    .map((part) =>
      part.type === 'diff'
        ? [
            ...(part.oldText
              ? part.oldText.split('\n').map((l) => `- ${l}`)
              : []),
            ...(part.newText ?? '').split('\n').map((l) => `+ ${l}`),
          ].join('\n')
        : (part.content?.text ?? ''),
    )
    .join('\n');

/** An agent that speaks the Agent Client Protocol: OpenCode and Mistral Vibe. */
function driver(say) {
  let agent;
  let session;
  let muted = false;
  let open = null;
  let turn = 0;
  let growing = '';
  /** The plan of this turn, while something in it is still to be done. */
  let plan = null;
  let prompts = 0;
  /** Requests that wait for a person. */
  const asking = new Map();

  const finish = () => {
    if (open) say.text(open, growing);
    open = null;
    growing = '';
  };

  const step = (update) => {
    const { toolCallId, kind, title, status, rawInput, content } = update;
    const command = rawInput?.command;
    say.step(toolCallId, {
      ...(kind ? { kind: KINDS[kind] ?? 'tool' } : {}),
      ...(title ? { title: rawInput?.description || title } : {}),
      ...(typeof command === 'string' ? { detail: command } : {}),
      ...(content ? { output: written(content) } : {}),
      ...(status === 'completed' ? { state: 'done' } : {}),
      ...(status === 'failed' ? { state: 'failed' } : {}),
    });
  };

  const update = (said) => {
    if (muted) return;
    if (said.sessionUpdate === 'agent_message_chunk') {
      const text = said.content?.text;
      if (!text) return;
      // Before anybody wrote, it is about the agent and not an answer.
      if (!turn) {
        say.note(text);
        return;
      }
      const key = said.messageId ?? `${session}:${turn}`;
      if (open !== key) finish();
      open = key;
      growing += text;
      say.grow(key, text);
    } else if (said.sessionUpdate === 'tool_call') {
      finish();
      turn += 1;
      step(said);
    } else if (said.sessionUpdate === 'tool_call_update') step(said);
    else if (said.sessionUpdate === 'plan') {
      const entries = said.entries ?? [];
      const over = entries.every((e) => e.status === 'completed');
      const key = `plan:${prompts}`;
      plan = over ? null : key;
      say.step(key, {
        kind: 'plan',
        title: 'Plan',
        state: over ? 'done' : 'running',
        detail: entries
          .map((e) => `${e.status === 'completed' ? '✓' : '·'} ${e.content}`)
          .join('\n'),
      });
    }
  };

  const asked = ({ id, method, params }) => {
    if (method !== 'session/request_permission') {
      agent.refuse(id);
      return;
    }
    const { toolCall = {}, options = [] } = params;
    const command = toolCall.rawInput?.command;
    const kinds = { allow_once: 'allow', allow_always: 'always' };
    finish();
    const key = `${id}:${toolCall.toolCallId}`;
    asking.set(key, id);
    say.ask(
      key,
      {
        kind: KINDS[toolCall.kind] ?? 'tool',
        title: toolCall.title,
        detail:
          typeof command === 'string' ? command : written(toolCall.content),
        step: toolCall.toolCallId,
        choices: options.map((o) => ({
          id: o.optionId,
          label: o.name,
          kind: kinds[o.kind] ?? 'deny',
        })),
      },
      ({ choice }) => {
        asking.delete(key);
        agent.answer(id, {
          outcome: options.some((o) => o.optionId === choice)
            ? { outcome: 'selected', optionId: choice }
            : { outcome: 'cancelled' },
        });
      },
    );
  };

  const opened = async (can) => {
    const place = {
      cwd: say.folder,
      mcpServers: say.flui
        ? [{ name: 'flui', command: 'flui', args: ['mcp'], env: [] }]
        : [],
    };
    const before = say.session();
    if (before && can?.sessionCapabilities?.resume) {
      await agent.call('session/resume', { sessionId: before, ...place });
      return before;
    }
    if (before && can?.loadSession) {
      muted = true;
      await agent.call('session/load', { sessionId: before, ...place });
      muted = false;
      return before;
    }
    const made = await agent.call('session/new', place);
    return made.sessionId;
  };

  return {
    start: async () => {
      const [command, args] = PROGRAMS[say.agent](process.env);
      agent = rpc(
        command,
        args,
        say.folder,
        {
          asked,
          told: ({ method, params }) => {
            if (method === 'session/update') update(params.update ?? {});
          },
          gone: say.gone,
        },
        { jsonrpc: '2.0' },
      );
      try {
        const hello = await agent.call('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'flui', title: 'Flui', version: '1' },
        });
        session = await opened(hello.agentCapabilities);
        say.keepSession(session);
      } catch (error) {
        const unsigned =
          error.code === -32000 || SIGN_IN.test(error.message ?? '');
        throw {
          message: error.message,
          ...(unsigned ? { note: 'sign-in' } : {}),
        };
      }
    },
    say: (text) => {
      turn += 1;
      prompts += 1;
      agent
        .call('session/prompt', {
          sessionId: session,
          prompt: [{ type: 'text', text }],
        })
        .then(
          ({ stopReason }) => {
            finish();
            if (plan && stopReason === 'end_turn') {
              say.step(plan, { state: 'done' });
            }
            plan = null;
            if (stopReason === 'refusal') say.note('It refused to go on.');
            if (/^max_/.test(stopReason ?? '')) {
              say.note('It stopped at its own limit. Write to go on.');
            }
            say.settle();
          },
          (error) => {
            finish();
            plan = null;
            const why = error.data?.message ?? error.message ?? '';
            if (!why) return;
            say.note(why, SIGN_IN.test(why) ? 'sign-in' : 'error');
            say.settle();
          },
        );
    },
    stop: () => {
      agent.tell('session/cancel', { sessionId: session });
      // The protocol leaves these to whoever cancels.
      for (const [key, id] of asking) {
        agent.answer(id, { outcome: { outcome: 'cancelled' } });
        say.withdraw(key);
      }
      asking.clear();
    },
    end: () => agent?.end(),
  };
}

module.exports = { driver };
