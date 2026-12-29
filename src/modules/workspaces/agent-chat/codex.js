'use strict';
const { rpc } = require('./lines.js');

const DECISIONS = [
  { id: 'accept', label: 'Allow', kind: 'allow' },
  { id: 'acceptForSession', label: 'Allow until it ends', kind: 'always' },
  { id: 'decline', label: 'Deny', kind: 'deny' },
];

const filesOf = (changes = []) => changes.map((c) => c.path).join(', ');
const diffOf = (changes = []) =>
  changes.map((c) => `${c.path}\n${c.diff}`).join('\n\n');

/** What Codex calls an item, as a step. Null for those that say nothing here. */
function shown(item) {
  if (item.type === 'commandExecution') {
    return {
      kind: 'command',
      title: 'Run a command',
      detail: item.command,
      output: item.aggregatedOutput ?? '',
    };
  }
  if (item.type === 'fileChange') {
    return {
      kind: 'edit',
      title: `Change ${filesOf(item.changes)}`,
      detail: diffOf(item.changes),
    };
  }
  if (item.type === 'mcpToolCall') {
    return {
      kind: 'tool',
      title: `${item.server}: ${item.tool}`,
      detail: JSON.stringify(item.arguments ?? {}, null, 2),
      output: item.error?.message ?? '',
    };
  }
  if (item.type === 'webSearch') {
    return { kind: 'web', title: `Search the web: ${item.query ?? ''}` };
  }
  if (item.type === 'plan') {
    return { kind: 'plan', title: 'Plan', detail: item.text };
  }
  if (item.type === 'collabAgentToolCall') {
    return {
      kind: 'agent',
      title: 'Give a task to another agent',
      detail: item.prompt ?? '',
    };
  }
  return null;
}

/** Codex, by its app server: the interface its own editor extension uses. */
function driver(say) {
  let codex;
  let thread;
  let turn = null;
  let stopWanted = false;
  let failure = null;
  const changes = new Map();

  const stop = () => {
    if (!turn) {
      stopWanted = true;
      return;
    }
    codex
      .call('turn/interrupt', { threadId: thread, turnId: turn })
      .catch(() => undefined);
  };

  const told = ({ method, params = {} }) => {
    if (params.threadId && thread && params.threadId !== thread) return;
    const { item } = params;
    if (method === 'turn/started') {
      turn = params.turn?.id;
      if (stopWanted) {
        stopWanted = false;
        stop();
      }
    } else if (method === 'item/agentMessage/delta') {
      say.grow(params.itemId, params.delta);
    } else if (method === 'item/started' || method === 'item/completed') {
      if (item.type === 'agentMessage') {
        if (method === 'item/completed') say.text(item.id, item.text);
        return;
      }
      if (item.type === 'fileChange') changes.set(item.id, item.changes);
      const step = shown(item);
      if (!step) return;
      const over = method === 'item/completed';
      const bad = item.status === 'failed' || item.status === 'declined';
      const done = bad ? 'failed' : 'done';
      say.step(item.id, { ...step, state: over ? done : 'running' });
    } else if (method === 'error') {
      if (!params.willRetry) failure = params.error;
    } else if (method === 'turn/completed') {
      const { status, error } = params.turn;
      const why = error ?? failure;
      turn = null;
      failure = null;
      if (status === 'failed' && why) {
        const signIn =
          why.codexErrorInfo === 'unauthorized' ||
          /401|unauthorized|api key/i.test(why.message);
        say.note(why.message, signIn ? 'sign-in' : 'error');
      }
      say.settle();
    } else if (method === 'serverRequest/resolved') {
      say.withdraw(String(params.requestId));
    }
  };

  const asked = ({ id, method, params }) => {
    const key = String(id);
    const decided = ({ choice }) =>
      codex.answer(id, {
        decision: DECISIONS.some((d) => d.id === choice) ? choice : 'decline',
      });
    if (method === 'item/commandExecution/requestApproval') {
      const question = {
        kind: 'command',
        title: params.reason || 'Run a command',
        detail: params.command ?? '',
        step: params.itemId,
        choices: DECISIONS,
      };
      say.ask(key, question, decided);
    } else if (method === 'item/fileChange/requestApproval') {
      const files = changes.get(params.itemId);
      const question = {
        kind: 'edit',
        title: params.reason || `Change ${filesOf(files) || 'files'}`,
        detail: files ? diffOf(files) : (params.grantRoot ?? ''),
        step: params.itemId,
        choices: DECISIONS,
      };
      say.ask(key, question, decided);
    } else if (method === 'item/permissions/requestApproval') {
      const question = {
        kind: 'tool',
        title: params.reason || 'It asks for more access',
        detail: JSON.stringify(params.permissions, null, 2),
        choices: [DECISIONS[0], DECISIONS[2]],
      };
      say.ask(key, question, ({ choice }) => {
        const { network, fileSystem } = params.permissions ?? {};
        const granted = {
          ...(network ? { network } : {}),
          ...(fileSystem ? { fileSystem } : {}),
        };
        codex.answer(id, {
          permissions: choice === 'accept' ? granted : {},
          scope: 'turn',
        });
      });
    } else if (method === 'item/tool/requestUserInput') {
      const questions = params.questions.map((q) => ({
        id: q.id,
        text: q.question,
        many: false,
        other: q.isOther || !q.options?.length,
        options: (q.options ?? []).map((o) => ({
          label: o.label,
          about: o.description,
        })),
      }));
      say.ask(key, { title: 'A question for you', questions }, ({ answers }) =>
        codex.answer(id, {
          answers: Object.fromEntries(
            Object.entries(answers ?? {}).map(([q, a]) => [q, { answers: a }]),
          ),
        }),
      );
    } else if (method === 'mcpServer/elicitation/request') {
      codex.answer(id, { action: 'decline', content: null, _meta: null });
    } else codex.refuse(id);
  };

  return {
    start: async () => {
      codex = rpc('codex', ['app-server'], say.folder, {
        asked,
        told,
        gone: say.gone,
      });
      await codex.call('initialize', {
        clientInfo: { name: 'flui', title: 'Flui', version: '1' },
        capabilities: null,
      });
      codex.tell('initialized');
      const { account, requiresOpenaiAuth } = await codex.call(
        'account/read',
        {},
      );
      if (!account && requiresOpenaiAuth) {
        throw { message: 'Codex is not signed in here.', note: 'sign-in' };
      }
      const { config = {} } = await codex.call('config/read', {
        includeLayers: false,
        cwd: say.folder,
      });
      // Its own sandbox needs what a Workspace does not have, and refuses every
      // command there. The Workspace is the fence, so it asks instead.
      const unset = !config.sandbox_mode && !config.approval_policy;
      const before = say.session();
      const place = {
        cwd: say.folder,
        ...(unset
          ? { sandbox: 'danger-full-access', approvalPolicy: 'untrusted' }
          : {}),
        ...(say.flui
          ? {
              config: {
                mcp_servers: { flui: { command: 'flui', args: ['mcp'] } },
              },
            }
          : {}),
      };
      const opened = before
        ? await codex.call('thread/resume', { threadId: before, ...place })
        : await codex.call('thread/start', place);
      thread = opened.thread.id;
      say.keepSession(thread);
    },
    say: (text) => {
      stopWanted = false;
      codex
        .call('turn/start', {
          threadId: thread,
          input: [{ type: 'text', text, text_elements: [] }],
        })
        .catch((error) => {
          if (!error.message) return;
          say.note(error.message, 'error');
          say.settle();
        });
    },
    stop,
    end: () => codex?.end(),
  };
}

module.exports = { driver };
