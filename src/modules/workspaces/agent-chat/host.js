'use strict';
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { cut, cutStart, readLines } = require('./lines.js');
const {
  KEPT,
  append,
  eventsAfter,
  keepMeta,
  leavePlace,
  list,
  metaOf,
  read,
  runningOn,
  socketOf,
  takePlace,
} = require('./kept.js');

const DRIVERS = {
  claude: () => require('./claude.js'),
  codex: () => require('./codex.js'),
  opencode: () => require('./acp.js'),
  pi: () => require('./pi.js'),
  vibe: () => require('./acp.js'),
};

const TEXT_MAX = 200_000;
const DETAIL_MAX = 6_000;
/** What somebody is asked to allow is shown whole, or says how much is not. */
const ASKED_MAX = 40_000;
const OUTPUT_MAX = 6_000;
const LOOK_EVERY_MS = 10_000;
/** Left alone it lets go, so that the Workspace can turn off. */
const ALONE_MS = 5 * 60_000;
const QUIET_MS = 30 * 60_000;
const UNANSWERED_MS = 12 * 3_600_000;
/** One that does not leave by itself is told to after three seconds. */
const LETS_GO_MS = 5_000;
const ONE_TAKES = 400 * 1024 * 1024;
/** Files with which a folder tells an agent what to run. */
const OWN_SETTINGS = [
  '.claude',
  '.mcp.json',
  '.codex',
  '.opencode',
  'opencode.json',
  'opencode.jsonc',
  '.pi',
  '.vibe',
];

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Of something too long, its two ends: what matters may be in either. */
function bothEnds(text) {
  if (text.length <= ASKED_MAX) return { detail: text };
  const half = ASKED_MAX / 2;
  const left = text.length - ASKED_MAX;
  return {
    detail: `${text.slice(0, half)}\n\n[…]\n\n${text.slice(-half)}`,
    left,
  };
}

/** Runs one conversation: the agent on one side, the pages open on the other. */
function host(id, agent, folder, ...startedWith) {
  if (!DRIVERS[agent] || !takePlace(id)) process.exit(1);
  // Loaded now: a newer version of Flui may take these files away.
  const { driver: programOf } = DRIVERS[agent]();
  const before = metaOf(id);
  const now = () => new Date().toISOString();
  const meta = {
    agent,
    folder,
    title: null,
    session: null,
    createdAt: now(),
    ...before,
    state: 'idle',
    seen: true,
    failed: false,
    stopped: false,
    updatedAt: now(),
  };
  /** Every page open on it, and whether somebody has that page in front of them. */
  const pages = new Map();
  const watched = () => [...pages.values()].some(Boolean);
  const partial = new Map();
  const steps = new Map();
  const asks = new Map();
  const queue = [];
  const heard = new Set();
  let n = eventsAfter(id, 0).events.at(-1)?.n ?? 0;
  /** The agent in use, and every one that has not left yet. */
  let driver = null;
  const alive = new Set();
  /** The turn being taken, and whether the agent has been told about it. */
  let turn = 0;
  let told = false;
  let trusting = null;
  /** What Flui lets it do, which may change while this runs. */
  let may = startedWith.join(' ');
  let maySince = 0;
  /** Something went wrong, and nothing was said after it. */
  let failed = false;
  /** Its owner stopped it, and nothing was asked of it since. */
  let stopped = false;
  let lastMoved = Date.now();
  let leaving = false;

  /** On its way out it writes nothing: its files may just have been deleted. */
  const keep = () => {
    if (!leaving) keepMeta(id, meta);
  };
  const send = (event) => {
    const line = `${JSON.stringify(event)}\n`;
    for (const page of pages.keys()) page.write(line);
  };
  const record = (event) => {
    if (leaving) return;
    lastMoved = Date.now();
    const said = { ...event, n: ++n, at: now() };
    try {
      append(id, said);
    } catch {
      // The disk may be full: the pages still follow it.
    }
    send(said);
  };
  const stateNow = () => ({
    type: 'state',
    state: meta.state,
    failed: meta.failed,
    stopped: meta.stopped,
  });
  const setState = (state) => {
    const bad = state === 'idle' && failed;
    const halted = state === 'idle' && stopped && !failed;
    const same = meta.failed === bad && meta.stopped === halted;
    if (meta.state === state && same) return;
    meta.state = state;
    meta.failed = bad;
    meta.stopped = halted;
    meta.seen = watched();
    meta.updatedAt = now();
    lastMoved = Date.now();
    keep();
    send(stateNow());
  };

  const say = {
    keepSession: (session) => {
      if (!session || session === meta.session) return;
      meta.session = session;
      keep();
    },
    /** A piece of a message being written. */
    grow: (key, text) => {
      if (!text) return;
      const all = (partial.get(key) ?? '') + text;
      if (all.length > TEXT_MAX) return;
      partial.set(key, all);
      send({ type: 'grow', id: key, text });
    },
    /** The whole message, once written. */
    text: (key, text) => {
      partial.delete(key);
      if (text?.trim()) {
        failed = false;
        record({ type: 'text', id: key, text: cut(text, TEXT_MAX) });
      } else send({ type: 'text', id: key, text: '' });
    },
    isGrowing: (key) => partial.has(key),
    step: (key, fields) => {
      const was = steps.get(key);
      if (!was) failed = false;
      const step = {
        kind: 'tool',
        title: '',
        state: 'running',
        ...was,
        ...fields,
      };
      step.title = cut(step.title, 300);
      if (step.output) step.output = cutStart(step.output, OUTPUT_MAX);
      steps.set(key, step);
      const event = {
        type: 'step',
        id: key,
        ...step,
        ...(step.detail ? { detail: cut(step.detail, DETAIL_MAX) } : {}),
      };
      const only = was && was.state === step.state && was.title === step.title;
      if (only && fields.output !== undefined) send(event);
      else if (!only || was.detail !== step.detail) record(event);
      if (step.state !== 'running') steps.delete(key);
    },
    ask: (key, question, answer) => {
      if (leaving) return;
      asks.set(key, answer);
      // Some name only the step they ask about, which was described before.
      const about = steps.get(question.step);
      const title = question.title || about?.title || 'It asks to go on';
      const detail =
        question.detail || about?.detail || (title.length > 300 ? title : '');
      record({
        type: 'ask',
        id: key,
        ...question,
        kind: about?.kind ?? question.kind ?? 'tool',
        title: cut(title, 300),
        detail: undefined,
        ...(detail ? bothEnds(detail) : {}),
      });
      setState('asking');
    },
    withdraw: (key) => {
      if (!asks.delete(key)) return;
      record({ type: 'answered', id: key, choice: null });
      if (!asks.size && meta.state === 'asking') setState('working');
    },
    note: (text, code) => {
      if (code) {
        // What it was writing came before what went wrong.
        for (const [key, half] of [...partial]) say.text(key, half);
        failed = !stopped;
      }
      record({
        type: 'note',
        text: cut(text, 1_000),
        ...(code ? { code } : {}),
      });
    },
    /** Its turn is over and it waits for somebody. */
    settle: () => {
      for (const [key, text] of [...partial]) say.text(key, text);
      for (const [key] of [...steps]) say.step(key, { state: 'failed' });
      for (const key of [...asks.keys()]) say.withdraw(key);
      const next = queue.shift();
      if (next) {
        record({ type: 'sent', id: next.id });
        begin(next);
      } else setState('idle');
    },
  };

  /** What one agent says. Once another took its place, nobody listens to it. */
  const voiceOf = (own) => {
    const heard =
      (take) =>
      (...args) =>
        driver === own ? take(...args) : undefined;
    // An agent may count from one again each time it starts.
    const named = (key) => `${own.tag}:${key}`;
    const about = (take) => heard((key, ...rest) => take(named(key), ...rest));
    return {
      folder,
      agent,
      flui: own.may.split(' ').includes('flui'),
      plans: own.may.split(' ').includes('plans'),
      session: () => meta.session,
      keepSession: heard(say.keepSession),
      grow: about(say.grow),
      text: about(say.text),
      isGrowing: about(say.isGrowing),
      step: about(say.step),
      ask: about((key, { step, ...question }, answer) =>
        say.ask(
          key,
          { ...question, ...(step ? { step: named(step) } : {}) },
          answer,
        ),
      ),
      withdraw: about(say.withdraw),
      note: heard(say.note),
      settle: heard(say.settle),
      gone: (why) => {
        alive.delete(own);
        own.left();
        if (leaving && !alive.size) process.exit(0);
        if (leaving || driver !== own) return;
        driver = null;
        // Still starting: whoever waits for it says why.
        if (own.starting) return;
        if (meta.state !== 'idle') lost(why);
        dropQueue();
        say.settle();
      },
    };
  };

  const dropQueue = () => {
    for (const { id: key } of queue.splice(0)) {
      record({ type: 'unsent', id: key });
    }
  };

  /** One the agent no longer has cannot be gone back to: the next message starts over. */
  const lost = (why) => {
    const forgotten =
      !!meta.session &&
      /(session|conversation|thread|rollout).*(not found|does not exist)|no (conversation|session|rollout)/i.test(
        why ?? '',
      );
    if (forgotten) {
      meta.session = null;
      keep();
    }
    say.note(
      forgotten
        ? 'The agent no longer remembers this conversation. Write again and it starts from there.'
        : why || 'It stopped by itself.',
      'broken',
    );
  };

  /** One start for whoever needs it, however many times it is wanted meanwhile. */
  const start = () => {
    if (driver?.may === may) return driver.ready;
    // Started under other rules: the conversation goes on in a new one.
    const before = driver;
    before?.program.end();
    const own = { tag: randomUUID().slice(0, 8), starting: true, may };
    own.gone = new Promise((resolve) => (own.left = resolve));
    driver = own;
    alive.add(own);
    own.program = programOf(voiceOf(own));
    // It may still be writing down the conversation the next one reads.
    const free = before && Promise.race([before.gone, wait(LETS_GO_MS)]);
    const goes = async () => {
      if (free) await free;
      if (!leaving && driver === own) return own.program.start();
      alive.delete(own);
      throw { message: 'It was stopped.' };
    };
    own.ready = goes().then(
      () => {
        own.starting = false;
        return own.program;
      },
      (error) => {
        own.program.end();
        if (driver === own) driver = null;
        throw error;
      },
    );
    return own.ready;
  };

  const begin = (message) => {
    const mine = ++turn;
    told = false;
    failed = false;
    stopped = false;
    setState('working');
    void (async () => {
      try {
        if (!fs.existsSync(folder)) {
          throw { message: `There is no folder ${folder} here.` };
        }
        const goes = await trusted();
        if (turn !== mine) return;
        if (!goes) {
          say.note('Nothing was started in this folder.');
          dropQueue();
          say.settle();
          return;
        }
        if (meta.state === 'asking') setState('working');
        const program = await start();
        if (turn !== mine) return;
        told = true;
        program.say(message.text);
      } catch (error) {
        if (turn !== mine) return;
        if (error?.note) say.note(error.message, error.note);
        else lost(error?.message);
        dropQueue();
        say.settle();
      }
    })();
  };

  /** Asked once for a folder that brings settings of its own, which can run programs. */
  const trusted = () => {
    const file = path.join(KEPT, 'trusted.json');
    const known = read(file, []);
    const brings = OWN_SETTINGS.filter((name) =>
      fs.existsSync(path.join(folder, name)),
    );
    if (!brings.length || known.includes(folder)) return Promise.resolve(true);
    return new Promise((resolve) => {
      trusting = randomUUID();
      say.ask(
        trusting,
        {
          title: 'Do you trust this folder?',
          detail: `${folder} brings its own settings for agents (${brings.join(', ')}). They can run programs.`,
          choices: [
            { id: 'yes', label: 'Trust it', kind: 'allow' },
            { id: 'no', label: 'Do not', kind: 'deny' },
          ],
        },
        ({ choice }) => {
          if (choice === 'yes') {
            fs.writeFileSync(file, JSON.stringify([...known, folder]), {
              mode: 0o600,
            });
          }
          resolve(choice === 'yes');
        },
      );
    });
  };

  const taken = {
    /** From the page opened last: one open for long may know the old rules. */
    may: ({ flags, since }) => {
      if (!Array.isArray(flags) || !(since >= maySince)) return;
      maySince = since;
      may = flags.join(' ');
    },
    say: ({ id: key, text }) => {
      if (typeof text !== 'string' || !text.trim() || heard.has(key)) return;
      heard.add(key);
      if (!meta.title) meta.title = cut(text.trim().split('\n')[0], 80);
      meta.updatedAt = now();
      keep();
      const waits = meta.state !== 'idle';
      record({ type: 'you', id: key, text, ...(waits ? { waits } : {}) });
      if (waits) queue.push({ id: key, text });
      else begin({ id: key, text });
    },
    answer: ({ id: key, choice, answers }) => {
      const answer = asks.get(key);
      if (!answer) return;
      asks.delete(key);
      record({
        type: 'answered',
        id: key,
        choice: choice ?? null,
        ...(answers ? { answers } : {}),
      });
      if (!asks.size) setState('working');
      answer({ choice, answers });
    },
    stop: () => {
      if (meta.state === 'idle') return;
      dropQueue();
      failed = false;
      stopped = true;
      const trust = asks.get(trusting);
      if (trust) {
        say.withdraw(trusting);
        trust({ choice: 'no' });
        return;
      }
      for (const [key, text] of [...partial]) say.text(key, text);
      record({ type: 'stopped' });
      if (told) {
        driver?.program.stop();
        return;
      }
      // It is still starting, and it must not hear of this one at all.
      turn += 1;
      say.settle();
    },
  };

  /** Left without an answer, or a phone put away before it was read, is not seen. */
  const look = () => {
    const seen = watched() || (meta.seen && meta.state !== 'asking');
    if (seen === meta.seen) return;
    meta.seen = seen;
    keep();
  };

  const leave = () => {
    if (leaving) return;
    leaving = true;
    for (const { program } of alive) program.end();
    leavePlace(id);
    for (const page of pages.keys()) page.end();
    setTimeout(() => process.exit(0), alive.size ? 9_000 : 200);
  };

  /** Each agent takes a few hundred megabytes, so the ones left alone make room. */
  const makeRoom = () => {
    const most = Math.max(
      2,
      Math.floor(process.constrainedMemory() / ONE_TAKES),
    );
    const others = list().filter((c) => c.id !== id && c.state !== 'off');
    if (others.length < most) return;
    const alone = others
      .filter((c) => c.state === 'idle')
      .filter((c) => Date.now() - Date.parse(c.updatedAt) > 60_000)
      .at(-1);
    const pid = alone && runningOn(alone.id);
    if (pid) process.kill(pid, 'SIGTERM');
  };

  setInterval(() => {
    const since = Date.now() - lastMoved;
    const limit = watched() ? QUIET_MS : ALONE_MS;
    if (meta.state === 'idle' && since > limit) leave();
    if (meta.state === 'asking' && since > UNANSWERED_MS) leave();
  }, LOOK_EVERY_MS);
  process.on('SIGTERM', leave);
  process.on('SIGHUP', () => undefined);
  process.on('uncaughtException', (error) => {
    say.note(cut(String(error?.message ?? error), 500), 'broken');
    setState('idle');
    leave();
  });

  keep();
  makeRoom();
  net
    .createServer((page) => {
      pages.set(page, false);
      page.on('error', () => undefined);
      page.on('close', () => {
        pages.delete(page);
        lastMoved = meta.state === 'idle' ? Date.now() : lastMoved;
        look();
      });
      page.write(`${JSON.stringify(stateNow())}\n`);
      for (const [key, text] of partial) {
        page.write(
          `${JSON.stringify({ type: 'grow', id: key, text, whole: true })}\n`,
        );
      }
      readLines(page, (message) => {
        if (leaving) return;
        if (message.do === 'look') {
          pages.set(page, message.on !== false);
          look();
        } else if (Object.hasOwn(taken, message.do)) taken[message.do](message);
      });
    })
    .listen(socketOf(id));
}

module.exports = { host };
