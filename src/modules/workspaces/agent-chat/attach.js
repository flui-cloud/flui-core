'use strict';
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const { readLines } = require('./lines.js');
const {
  endedBadly,
  eventsAfter,
  isGone,
  metaOf,
  runningOn,
  socketOf,
} = require('./kept.js');

/** A page says it is there more often than this. */
const SILENCE_MS = 100_000;
const STARTED_IN_MS = 10_000;
const LOOK_EVERY_MS = 1_500;

const out = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

/**
 * One page looking at a conversation. What was said comes from the file and
 * what is being said from the process that runs it, which is started only when
 * there is something to do: reading an old conversation starts nothing.
 */
function attach(id, afterArg, agent, folder, ...flags) {
  const since = Date.now();
  let after = Number(afterArg) || 0;
  let link = null;
  let coming = null;
  let missing = false;
  /** Whether this page is in front of somebody. */
  let looking = true;
  /** Something was kept of it, so without its files it is not new but deleted. */
  let known = after > 0;

  const pass = (event) => {
    if (event.n) {
      if (event.n <= after) return;
      after = event.n;
      known = true;
    }
    out(event);
  };

  const isOff = () => {
    const meta = metaOf(id);
    out({
      type: 'state',
      state: 'off',
      failed: endedBadly(meta),
      stopped: !!meta?.stopped,
    });
  };

  const isMissing = () => {
    missing ||= isGone(id) || (!metaOf(id) && (known || !agent));
    return missing;
  };

  const catchUp = () => {
    const { events, cut } = eventsAfter(id, after);
    if (cut) out({ type: 'cut' });
    events.forEach(pass);
  };

  const connect = () =>
    new Promise((resolve, reject) => {
      const socket = net.connect(socketOf(id));
      // It greets with how it is, and until then this knows nothing.
      const early = [];
      let reading = false;
      socket.on('error', reject);
      socket.on('connect', () => {
        readLines(socket, (event) => {
          if (reading) pass(event);
          else early.push(event);
          resolve();
        });
        // Listened to first and read after, so nothing falls in between.
        catchUp();
        reading = true;
        early.forEach(pass);
        link = socket;
        socket.write(`${JSON.stringify({ do: 'may', flags, since })}\n`);
        socket.write(`${JSON.stringify({ do: 'look', on: looking })}\n`);
      });
      socket.on('close', () => {
        // It may have been on its way out, and never have said a word.
        reject(new Error('gone'));
        if (link !== socket) return;
        link = null;
        catchUp();
        out({ type: 'lost' });
        isOff();
        if (isMissing()) out({ type: 'missing' });
      });
    });

  const startHost = async () => {
    if (isMissing()) return out({ type: 'missing' });
    const meta = metaOf(id) ?? { agent, folder };
    const run = () =>
      spawn(
        process.execPath,
        [
          path.join(__dirname, 'agent-chat'),
          'host',
          id,
          meta.agent,
          meta.folder,
          ...flags,
        ],
        { detached: true, stdio: 'ignore' },
      ).unref();
    run();
    const limit = Date.now() + STARTED_IN_MS;
    for (let i = 1; Date.now() < limit; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      // The one before may have been leaving, and still in its place.
      if (i % 20 === 0 && !runningOn(id)) run();
      try {
        return await connect();
      } catch {
        continue;
      }
    }
    return out({ type: 'note', code: 'broken', text: 'It did not start.' });
  };

  const toHost = async (message) => {
    if (!link) {
      // Only something to say starts it: the rest is about what is running.
      if (message.do !== 'say') return;
      if (coming) await coming;
      if (!link) {
        coming ??= startHost().finally(() => (coming = null));
        await coming;
      }
    }
    link?.write(`${JSON.stringify(message)}\n`);
  };

  let heard = setTimeout(() => process.exit(0), SILENCE_MS);
  readLines(process.stdin, (message) => {
    clearTimeout(heard);
    heard = setTimeout(() => process.exit(0), SILENCE_MS);
    if (message.do === 'bye') process.exit(0);
    if (message.do === 'look') looking = message.on !== false;
    if (message.do !== 'ping') void toHost(message);
  });
  process.stdin.on('end', () => process.exit(0));
  process.stdout.on('error', () => process.exit(0));

  const begin = async () => {
    if (isMissing()) return out({ type: 'missing' });
    const meta = metaOf(id);
    if (meta) known = true;
    const on = !!runningOn(id);
    out({
      type: 'hello',
      agent: meta?.agent ?? agent,
      folder: meta?.folder ?? folder,
      title: meta?.title ?? null,
    });
    if (on) await connect().catch(() => catchUp());
    else catchUp();
    if (!link) isOff();
    out({ type: 'ready' });
    return setInterval(look, LOOK_EVERY_MS);
  };

  /** Started by another page, or deleted there. */
  const look = () => {
    if (link || coming || missing) return;
    if (isMissing()) out({ type: 'missing' });
    else if (runningOn(id)) {
      coming = connect()
        .catch(() => undefined)
        .finally(() => (coming = null));
    }
  };
  void begin();
}

module.exports = { attach };
