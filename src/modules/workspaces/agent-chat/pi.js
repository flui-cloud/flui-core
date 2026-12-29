'use strict';
const { randomUUID } = require('node:crypto');
const { launch } = require('./lines.js');

const SIGN_IN = /api key|\/login|no model|not authenticated|unauthorized|401/i;

const textOf = (content) =>
  (Array.isArray(content) ? content : [])
    .map((part) => part?.text ?? '')
    .join('');

function shown(name, args = {}) {
  const file = args.path ?? args.file_path;
  if (name === 'bash') {
    return { kind: 'command', title: 'Run a command', detail: args.command };
  }
  if (name === 'read') return { kind: 'read', title: `Read ${file}` };
  if (name === 'write') {
    return { kind: 'edit', title: `Write ${file}`, detail: args.content };
  }
  if (name === 'edit') {
    return {
      kind: 'edit',
      title: `Change ${file}`,
      detail: JSON.stringify(args.edits ?? args, null, 2),
    };
  }
  return { kind: 'tool', title: name, detail: JSON.stringify(args, null, 2) };
}

/** Pi, by its RPC mode. It asks for no permission: that is how Pi works. */
function driver(say) {
  let pi;
  let message = randomUUID();
  const waiting = new Map();

  const call = (type, fields = {}) =>
    new Promise((resolve, reject) => {
      const id = randomUUID();
      waiting.set(id, { resolve, reject });
      pi.send({ id, type, ...fields });
    });

  const dialog = ({ id, method, title, message: more, options }) => {
    const respond = (fields) =>
      pi.send({ type: 'extension_ui_response', id, ...fields });
    if (method === 'confirm') {
      const choices = [
        { id: 'yes', label: 'Yes', kind: 'allow' },
        { id: 'no', label: 'No', kind: 'deny' },
      ];
      say.ask(id, { title, detail: more, choices }, ({ choice }) =>
        respond({ confirmed: choice === 'yes' }),
      );
    } else if (['select', 'input', 'editor'].includes(method)) {
      const question = {
        id: 'q',
        text: title,
        many: false,
        other: method !== 'select',
        options: (options ?? []).map((label) => ({ label })),
      };
      say.ask(
        id,
        { title: 'A question for you', questions: [question] },
        ({ answers }) => {
          const [value] = answers?.q ?? [];
          respond(value === undefined ? { cancelled: true } : { value });
        },
      );
    }
  };

  const updated = ({ type, contentIndex, delta, content }) => {
    const key = `${message}:${contentIndex}`;
    if (type === 'text_delta') say.grow(key, delta);
    else if (type === 'text_end') say.text(key, content);
  };

  const take = (event) => {
    const { type, toolCallId: tool } = event;
    if (type === 'response') {
      const wait = waiting.get(event.id);
      waiting.delete(event.id);
      if (event.success) wait?.resolve(event.data ?? {});
      else wait?.reject({ message: event.error });
    } else if (type === 'message_start') message = randomUUID();
    else if (type === 'message_update') updated(event.assistantMessageEvent);
    else if (type === 'message_end') {
      const { stopReason, errorMessage } = event.message;
      if (stopReason === 'error' && errorMessage) {
        say.note(
          errorMessage,
          SIGN_IN.test(errorMessage) ? 'sign-in' : 'error',
        );
      }
    } else if (type === 'tool_execution_start') {
      say.step(tool, shown(event.toolName, event.args));
    } else if (type === 'tool_execution_update') {
      say.step(tool, { output: textOf(event.partialResult?.content) });
    } else if (type === 'tool_execution_end') {
      say.step(tool, {
        state: event.isError ? 'failed' : 'done',
        output: textOf(event.result?.content),
      });
    } else if (type === 'extension_ui_request') dialog(event);
    else if (type === 'agent_settled') say.settle();
  };

  return {
    start: async () => {
      const session = say.session();
      pi = launch(
        'pi',
        ['--mode', 'rpc', ...(session ? ['--session', session] : [])],
        say.folder,
        {
          said: take,
          gone: (why) => {
            for (const { reject } of waiting.values()) reject({ message: why });
            waiting.clear();
            say.gone(why);
          },
        },
      );
      const { sessionId, model } = await call('get_state');
      if (!model) {
        throw { message: 'Pi has no model to use yet.', note: 'sign-in' };
      }
      say.keepSession(sessionId);
    },
    say: (text) => {
      call('prompt', { message: text }).then(
        ({ disposition }) => {
          if (disposition === 'handled') say.settle();
        },
        ({ message: why }) => {
          if (!why) return;
          say.note(why, SIGN_IN.test(why) ? 'sign-in' : 'error');
          say.settle();
        },
      );
    },
    stop: () => void call('abort').catch(() => undefined),
    end: () => pi?.end(),
  };
}

module.exports = { driver };
