'use strict';
const { randomUUID } = require('node:crypto');
const { launch } = require('./lines.js');

const NOT_SIGNED_IN =
  /not logged in|please run \/login|invalid api key|authentication_|oauth token/i;

const said = (content) =>
  typeof content === 'string'
    ? content
    : (Array.isArray(content) ? content : [])
        .map((part) => part?.text ?? '')
        .join('');

const changed = (before, after) =>
  [
    ...String(before ?? '')
      .split('\n')
      .map((line) => `- ${line}`),
    ...String(after ?? '')
      .split('\n')
      .map((line) => `+ ${line}`),
  ].join('\n');

/** What a tool is about to do, in the words of a person. */
function shown(name, input = {}) {
  const file = input.file_path ?? input.notebook_path;
  if (name === 'Bash') {
    return {
      kind: 'command',
      title: input.description || 'Run a command',
      detail: input.command,
    };
  }
  if (name === 'Read') return { kind: 'read', title: `Read ${file}` };
  if (name === 'Write') {
    return { kind: 'edit', title: `Write ${file}`, detail: input.content };
  }
  if (name === 'Edit') {
    return {
      kind: 'edit',
      title: `Change ${file}`,
      detail: changed(input.old_string, input.new_string),
    };
  }
  if (name === 'NotebookEdit') {
    return { kind: 'edit', title: `Change ${file}`, detail: input.new_source };
  }
  if (name === 'WebFetch') return { kind: 'web', title: `Open ${input.url}` };
  if (name === 'WebSearch') {
    return { kind: 'web', title: `Search the web: ${input.query}` };
  }
  if (name === 'Task' || name === 'Agent') {
    return {
      kind: 'agent',
      title: input.description || 'Give a task to another agent',
      detail: input.prompt,
    };
  }
  if (name === 'ExitPlanMode') {
    return {
      kind: 'plan',
      title: 'Go ahead with this plan?',
      detail: input.plan,
    };
  }
  const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? [];
  return {
    kind: 'tool',
    title: server ? `${server}: ${tool.replaceAll('_', ' ')}` : name,
    detail: Object.keys(input).length ? JSON.stringify(input, null, 2) : '',
  };
}

/** Claude Code, by its own streaming input and output. */
function driver(say) {
  let child;
  let open = null;
  let message = '';
  let stopping = false;
  let ready = null;
  const asked = new Map();
  /** Questions are asked, not told as something it did. */
  const told = new Set();

  const answer = (id, response) =>
    child.send({
      type: 'control_response',
      response: { subtype: 'success', request_id: id, response },
    });

  const permission = (id, request) => {
    const { tool_name: tool, input, permission_suggestions: always } = request;
    asked.set(id, input);
    if (tool === 'AskUserQuestion' && Array.isArray(input?.questions)) {
      const questions = input.questions.map((q) => ({
        id: q.question,
        text: q.question,
        many: !!q.multiSelect,
        other: true,
        options: (q.options ?? []).map((o) => ({
          label: o.label,
          about: o.description,
        })),
      }));
      say.ask(id, { title: 'A question for you', questions }, ({ answers }) => {
        asked.delete(id);
        if (!answers) {
          answer(id, { behavior: 'deny', message: 'They did not answer.' });
          return;
        }
        const told = Object.fromEntries(
          Object.entries(answers).map(([q, a]) => [q, a.join(', ')]),
        );
        answer(id, {
          behavior: 'allow',
          updatedInput: { ...input, answers: told },
        });
      });
      return;
    }
    const what = shown(tool, input);
    say.ask(
      id,
      {
        ...what,
        step: request.tool_use_id,
        choices: [
          { id: 'allow', label: 'Allow', kind: 'allow' },
          ...(always?.length
            ? [{ id: 'always', label: 'Always allow this', kind: 'always' }]
            : []),
          { id: 'deny', label: 'Deny', kind: 'deny' },
        ],
      },
      ({ choice }) => {
        asked.delete(id);
        if (choice !== 'allow' && choice !== 'always') {
          answer(id, { behavior: 'deny', message: 'They said no.' });
          return;
        }
        answer(id, {
          behavior: 'allow',
          updatedInput: input,
          ...(choice === 'always' ? { updatedPermissions: always } : {}),
        });
      },
    );
  };

  const blocks = ({
    message: { content },
    parent_tool_use_id: inside,
    error,
  }) => {
    if (inside) return;
    for (const block of Array.isArray(content) ? content : []) {
      if (block.type === 'text' && !error) {
        say.text(open ?? randomUUID(), block.text);
        open = null;
      } else if (
        block.type === 'tool_use' &&
        block.name !== 'AskUserQuestion'
      ) {
        told.add(block.id);
        say.step(block.id, shown(block.name, block.input));
      }
    }
  };

  const results = ({ message: { content }, parent_tool_use_id: inside }) => {
    if (inside || !Array.isArray(content)) return;
    for (const block of content) {
      if (block.type !== 'tool_result' || !told.delete(block.tool_use_id))
        continue;
      say.step(block.tool_use_id, {
        state: block.is_error ? 'failed' : 'done',
        output: said(block.content),
      });
    }
  };

  const streamed = ({ event, parent_tool_use_id: inside }) => {
    if (inside) return;
    if (event.type === 'message_start') message = event.message.id;
    if (event.type === 'content_block_start') {
      open =
        event.content_block.type === 'text'
          ? `${message}:${event.index}`
          : null;
    }
    if (event.type === 'content_block_delta' && open) {
      say.grow(open, event.delta.text);
    }
  };

  const ended = (result) => {
    const why = said(result.result) || (result.errors ?? []).join(' ');
    if (result.is_error && !stopping) {
      if (NOT_SIGNED_IN.test(why)) say.note(why, 'sign-in');
      else say.note(why || 'It ended with an error.', 'error');
    }
    stopping = false;
    open = null;
    say.settle();
  };

  /**
   * It says what it is signed in with before anything is sent. A plan is for
   * Anthropic's own programs, so here it works only where Flui is set to let it.
   */
  const mayTalk = ({ account = {} }) => {
    const { apiKeySource: key, tokenSource: token, apiProvider } = account;
    if (key && token === 'claude.ai') {
      say.note(
        'Claude Code found an API key in this Workspace and uses it, not your plan.',
      );
    }
    if (key || token === 'ANTHROPIC_AUTH_TOKEN') return;
    if (apiProvider && apiProvider !== 'firstParty') return;
    if (token === 'none') {
      throw { message: 'Claude Code is not signed in here.', note: 'sign-in' };
    }
    if (say.plans) return;
    throw {
      message:
        'Claude Code is signed in with a Claude plan here. Plans work in its own terminal; this chat needs an API key.',
      note: 'plan',
    };
  };

  const take = (event) => {
    if (event.session_id) say.keepSession(event.session_id);
    if (event.type === 'stream_event') streamed(event);
    else if (event.type === 'assistant') blocks(event);
    else if (event.type === 'user') results(event);
    else if (event.type === 'result') ended(event);
    else if (event.type === 'control_response') {
      ready?.resolve(event.response.response ?? {});
      ready = null;
    } else if (event.type === 'control_cancel_request') {
      asked.delete(event.request_id);
      say.withdraw(event.request_id);
    } else if (event.type === 'control_request') {
      if (event.request.subtype === 'can_use_tool') {
        permission(event.request_id, event.request);
        return;
      }
      child.send({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: event.request_id,
          error: 'Not supported here',
        },
      });
    }
  };

  return {
    start: async () => {
      const session = say.session();
      const flui = JSON.stringify({
        mcpServers: { flui: { command: 'flui', args: ['mcp'] } },
      });
      child = launch(
        'claude',
        [
          '-p',
          '--input-format=stream-json',
          '--output-format=stream-json',
          '--verbose',
          '--include-partial-messages',
          '--permission-prompt-tool=stdio',
          ...(session ? [`--resume=${session}`] : []),
          ...(say.flui ? [`--mcp-config=${flui}`] : []),
        ],
        say.folder,
        {
          said: take,
          gone: (why) => {
            ready?.reject({ message: why });
            ready = null;
            say.gone(why);
          },
        },
      );
      const hello = new Promise((resolve, reject) => {
        ready = { resolve, reject };
      });
      child.send({
        type: 'control_request',
        request_id: randomUUID(),
        request: { subtype: 'initialize', hooks: null },
      });
      mayTalk(await hello);
    },
    say: (text) => {
      stopping = false;
      child.send({ type: 'user', message: { role: 'user', content: text } });
    },
    stop: () => {
      stopping = true;
      child.send({
        type: 'control_request',
        request_id: randomUUID(),
        request: { subtype: 'interrupt' },
      });
    },
    end: () => child?.end(),
  };
}

module.exports = { driver };
