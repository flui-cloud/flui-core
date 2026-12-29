'use strict';
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

/** One JSON object a line, split on LF only: other separators are text. */
function readLines(stream, take) {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  stream.on('data', (chunk) => {
    const parts = (rest + decoder.write(chunk)).split('\n');
    rest = parts.pop();
    for (const part of parts) {
      let said;
      try {
        said = JSON.parse(part);
      } catch {
        continue;
      }
      if (said && typeof said === 'object') take(said);
    }
  });
}

const cut = (text, most) => {
  const all = typeof text === 'string' ? text : '';
  return all.length > most ? `${all.slice(0, most)}…` : all;
};
const cutStart = (text, most) => {
  const all = typeof text === 'string' ? text : '';
  return all.length > most ? `…${all.slice(-most)}` : all;
};

/** The agent as its owner's own terminal would start it, with their settings. */
function launch(command, args, folder, on) {
  const child = spawn(
    '/bin/bash',
    ['-lc', 'ulimit -c 0; exec "$0" "$@"', command, ...args],
    { cwd: folder, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let complaint = '';
  child.stderr.on('data', (d) => {
    complaint = (complaint + String(d)).slice(-2_000);
  });
  child.stdin.on('error', () => undefined);
  readLines(child.stdout, on.said);
  child.on('error', (error) => on.gone(String(error)));
  // Its output may still be on the way when it has already left.
  child.on('close', () => on.gone(complaint.trim()));
  return {
    send: (message) => child.stdin.write(`${JSON.stringify(message)}\n`),
    end: () => {
      child.stdin.end();
      setTimeout(() => child.kill('SIGTERM'), 3_000).unref();
      setTimeout(() => child.kill('SIGKILL'), 8_000).unref();
    },
  };
}

/** Requests and answers over JSON-RPC, as Codex and the agents that speak ACP do. */
function rpc(command, args, folder, on, envelope = {}) {
  let last = 0;
  const waiting = new Map();
  const child = launch(command, args, folder, {
    said: (message) => {
      if (message.method && message.id !== undefined) on.asked(message);
      else if (message.method) on.told(message);
      else if (waiting.has(message.id)) {
        const { resolve, reject } = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error) reject(message.error);
        else resolve(message.result ?? {});
      }
    },
    gone: (why) => {
      for (const { reject } of waiting.values()) reject({ message: why });
      waiting.clear();
      on.gone(why);
    },
  });
  return {
    call: (method, params) =>
      new Promise((resolve, reject) => {
        const id = ++last;
        waiting.set(id, { resolve, reject });
        child.send({ ...envelope, id, method, params });
      }),
    tell: (method, params) => child.send({ ...envelope, method, params }),
    answer: (id, result) => child.send({ ...envelope, id, result }),
    refuse: (id) =>
      child.send({
        ...envelope,
        id,
        error: { code: -32601, message: 'Not supported here' },
      }),
    end: child.end,
  };
}

module.exports = { cut, cutStart, launch, readLines, rpc };
