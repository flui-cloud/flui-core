'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const HOME = process.env.HOME || '/home/dev';
const KEPT = path.join(HOME, '.flui-workspace', 'agents');
/** Gone when the Workspace turns off, like what it points at. */
const LIVE = '/tmp/flui-agents';
const SHOWN = 50;
const REPLAY_MAX = 600_000;

const GONE = path.join(KEPT, 'gone');
const GONE_FOR_MS = 30 * 86_400_000;

const dirOf = (id) => path.join(KEPT, id);
const socketOf = (id) => path.join(LIVE, `${id}.sock`);
const pidFileOf = (id) => path.join(LIVE, `${id}.pid`);

function read(file, otherwise) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return otherwise;
  }
}

const metaOf = (id) => read(path.join(dirOf(id), 'meta.json'), null);

/** Of one that runs no more: it went wrong, or it was cut off half way. */
const endedBadly = (meta) =>
  !!meta && (!!meta.failed || (meta.state ?? 'idle') !== 'idle');

function keepMeta(id, meta) {
  fs.mkdirSync(dirOf(id), { recursive: true, mode: 0o700 });
  const file = path.join(dirOf(id), 'meta.json');
  fs.writeFileSync(`${file}.new`, JSON.stringify(meta), { mode: 0o600 });
  fs.renameSync(`${file}.new`, file);
}

/** The process that runs a conversation, or null. */
function runningOn(id) {
  try {
    const pid = Number(fs.readFileSync(pidFileOf(id), 'utf8'));
    if (!pid) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/** False when another one runs it already. */
function takePlace(id) {
  if (isGone(id)) return false;
  fs.mkdirSync(LIVE, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(pidFileOf(id), String(process.pid), { flag: 'wx' });
      fs.rmSync(socketOf(id), { force: true });
      if (!isGone(id)) return true;
      // Deleted while it was starting.
      fs.rmSync(pidFileOf(id), { force: true });
      return false;
    } catch {
      if (runningOn(id)) return false;
      fs.rmSync(pidFileOf(id), { force: true });
    }
  }
  return false;
}

function leavePlace(id) {
  fs.rmSync(socketOf(id), { force: true });
  fs.rmSync(pidFileOf(id), { force: true });
}

const eventsFile = (id) => path.join(dirOf(id), 'events.jsonl');

function append(id, event) {
  fs.appendFileSync(eventsFile(id), `${JSON.stringify(event)}\n`, {
    mode: 0o600,
  });
}

/** What happened after `after`: of a long conversation, the last part. */
function eventsAfter(id, after) {
  let raw = '';
  try {
    raw = fs.readFileSync(eventsFile(id), 'utf8');
  } catch {
    return { events: [], cut: false };
  }
  const events = [];
  let size = 0;
  let cut = false;
  for (const line of raw.split('\n').reverse()) {
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.n <= after) break;
    size += line.length;
    if (size > REPLAY_MAX) {
      cut = true;
      break;
    }
    events.push(event);
  }
  return { events: events.reverse(), cut };
}

function list() {
  let ids = [];
  try {
    ids = fs.readdirSync(KEPT).filter((name) => ID.test(name));
  } catch {
    return [];
  }
  return ids
    .map((id) => ({ id, meta: metaOf(id) }))
    .filter(({ meta }) => meta)
    .map(({ id, meta }) => ({
      id,
      agent: meta.agent,
      folder: meta.folder,
      title: meta.title,
      state: runningOn(id) ? meta.state : 'off',
      seen: runningOn(id) ? !!meta.seen : true,
      failed: runningOn(id) ? !!meta.failed : endedBadly(meta),
      stopped: !!meta.stopped,
      updatedAt: meta.updatedAt,
    }))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
    .slice(0, SHOWN);
}

/** A page still open on a deleted one must not bring it back. */
const isGone = (id) => fs.existsSync(path.join(GONE, id));

function markGone(id) {
  fs.mkdirSync(GONE, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(GONE)) {
    const file = path.join(GONE, name);
    if (Date.now() - fs.statSync(file).mtimeMs > GONE_FOR_MS) {
      fs.rmSync(file, { force: true });
    }
  }
  fs.writeFileSync(path.join(GONE, id), '');
}

function forget(id) {
  markGone(id);
  const pid = runningOn(id);
  if (pid) {
    process.kill(pid, 'SIGTERM');
    // It takes its socket away first, and from then on it writes nothing.
    const nap = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 40 && fs.existsSync(socketOf(id)); i++) {
      Atomics.wait(nap, 0, 0, 50);
    }
  }
  fs.rmSync(dirOf(id), { recursive: true, force: true });
}

module.exports = {
  ID,
  HOME,
  KEPT,
  append,
  endedBadly,
  eventsAfter,
  forget,
  isGone,
  keepMeta,
  leavePlace,
  list,
  metaOf,
  read,
  runningOn,
  socketOf,
  takePlace,
};
