import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CHAT_PROGRAM } from './workspace-chat.core';

const PROGRAM = join(__dirname, CHAT_PROGRAM, CHAT_PROGRAM);
const kept = jest.requireActual<{
  socketOf(id: string): string;
  runningOn(id: string): number;
}>(join(__dirname, CHAT_PROGRAM, 'kept.js'));

/** Speaks as Claude Code does, and writes down what it was told. */
const CLAUDE = `#!${process.execPath}
const fs = require('node:fs');
const at = (name) => process.env.HOME + '/' + name;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const heard = (what) => fs.appendFileSync(at('heard'), what + '\\n');
const start = JSON.parse(fs.readFileSync(at('start'), 'utf8'));
process.on('SIGTERM', () => setTimeout(() => process.exit(0), start.lingers ?? 0));
process.stdin.on('end', () => setTimeout(() => process.exit(0), start.lingers ?? 0));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.request?.subtype === 'initialize') setTimeout(() => out({ type: 'control_response', response: {
    request_id: m.request_id, response: { account: start.account } } }), start.takes ?? 0);
  else if (m.request?.subtype === 'interrupt') {
    if (heard.last === 'ask and leave') process.exit(1);
    out({ type: 'result', result: '' });
  }
  else if (m.type === 'user') {
    heard(m.message.content);
    const input = { command: 'x'.repeat(50000) + 'THE END' };
    heard.last = m.message.content;
    if (m.message.content.startsWith('ask')) out({ type: 'control_request', request_id: 'r', request: {
      subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 't', input } });
    else if (m.message.content === 'break') {
      out({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm' } } });
      out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } });
      out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half' } } });
      out({ type: 'result', is_error: true, result: 'It broke' });
    } else {
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 're ' + m.message.content }] } });
      out({ type: 'result', result: '' });
    }
  }
});
`;

type Event = Record<string, any>;

const until = async <T>(look: () => T, ms = 8_000): Promise<T> => {
  const limit = Date.now() + ms;
  for (;;) {
    const found = look();
    if (found || Date.now() > limit) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
const nap = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('A conversation inside a Workspace', () => {
  let home: string;
  let id: string;
  const open: ChildProcess[] = [];

  const start = (how: object) =>
    writeFileSync(
      join(home, 'start'),
      JSON.stringify({ account: { apiKeySource: 'env' }, ...how }),
    );
  const heard = () =>
    existsSync(join(home, 'heard'))
      ? readFileSync(join(home, 'heard'), 'utf8').trim().split('\n')
      : [];
  const env = () => ({ HOME: home, PATH: process.env.PATH });

  const page = (after = 0, ...flags: string[]) => {
    const child = spawn(
      process.execPath,
      [PROGRAM, 'attach', id, String(after), 'claude', home, ...flags],
      { env: env() },
    );
    open.push(child);
    const events: Event[] = [];
    let rest = '';
    child.stdout!.on('data', (d) => {
      const lines = (rest + String(d)).split('\n');
      rest = lines.pop()!;
      events.push(...lines.map((line) => JSON.parse(line)));
    });
    const tell = (m: object) => child.stdin!.write(`${JSON.stringify(m)}\n`);
    return {
      events,
      say: (text: string) => tell({ do: 'say', id: randomUUID(), text }),
      stop: () => tell({ do: 'stop' }),
      look: (on: boolean) => tell({ do: 'look', on }),
      leave: () => child.kill(),
      of: (type: string) => events.filter((e) => e.type === type),
      texts: () => events.filter((e) => e.type === 'text').map((e) => e.text),
      ready: () => until(() => events.some((e) => e.type === 'ready')),
      state: () => events.filter((e) => e.type === 'state').at(-1)?.state,
      failed: () => events.filter((e) => e.type === 'state').at(-1)?.failed,
      stopped: () => events.filter((e) => e.type === 'state').at(-1)?.stopped,
    };
  };
  const forget = () =>
    spawnSync(process.execPath, [PROGRAM, 'forget', id], { env: env() });
  const list = () =>
    JSON.parse(
      String(
        spawnSync(process.execPath, [PROGRAM, 'list'], { env: env() }).stdout,
      ),
    ) as Event[];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'chat-'));
    id = randomUUID();
    mkdirSync(join(home, 'bin'));
    writeFileSync(join(home, 'bin', 'claude'), CLAUDE);
    chmodSync(join(home, 'bin', 'claude'), 0o755);
    writeFileSync(
      join(home, '.bash_profile'),
      `export PATH="${join(home, 'bin')}:$PATH"\n`,
    );
    start({});
  });
  afterEach(() => {
    forget();
    open.splice(0).forEach((child) => child.kill());
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  it('answers, and the same words are there for whoever opens it later', async () => {
    const a = page();
    await a.ready();
    a.say('hi');
    await until(() => a.texts().length && a.state() === 'idle');
    expect(a.texts()).toEqual(['re hi']);
    const b = page();
    await b.ready();
    expect(b.texts()).toEqual(['re hi']);
  });

  it('never tells the agent what was stopped while it was starting', async () => {
    start({ takes: 1_200 });
    const a = page();
    await a.ready();
    a.say('wrong');
    await until(() => a.state() === 'working');
    a.stop();
    await until(() => a.state() === 'idle');
    expect(a.of('stopped')).toHaveLength(1);
    expect(a.stopped()).toBe(true);
    expect(list()[0]).toMatchObject({ stopped: true, failed: false });
    a.say('right');
    await until(() => a.texts().length && a.state() === 'idle');
    expect(heard()).toEqual(['right']);
    expect(a.stopped()).toBe(false);
    expect(list()[0].stopped).toBe(false);
  });

  it.each(['ask', 'ask and leave'])(
    'stays stopped, also once its program is gone, when it was told to %s',
    async (words) => {
      const a = page();
      await a.ready();
      a.say(words);
      await until(() => a.of('ask').length);
      a.stop();
      await until(() => a.state() === 'idle');
      expect(a.stopped()).toBe(true);
      expect(a.failed()).toBe(false);
      expect(list()[0]).toMatchObject({ stopped: true, failed: false });
      process.kill(kept.runningOn(id), 'SIGTERM');
      await until(() => a.state() === 'off');
      expect(a.stopped()).toBe(true);
      expect(list()[0]).toMatchObject({ state: 'off', stopped: true });
    },
  );

  it('goes on with a new agent while the refused one is still leaving', async () => {
    start({ account: { tokenSource: 'none' }, lingers: 1_500 });
    const a = page();
    await a.ready();
    a.say('one');
    await until(() => a.of('note').length && a.state() === 'idle');
    expect(a.of('note')[0].code).toBe('sign-in');
    start({ takes: 2_000 });
    a.say('two');
    await until(() => a.texts().length && a.state() === 'idle');
    expect(a.texts()).toEqual(['re two']);
    expect(a.of('note')).toHaveLength(1);
    expect(a.state()).toBe('idle');
  });

  it('says it is not done, until it goes well', async () => {
    start({ account: { tokenSource: 'none' } });
    const a = page();
    await a.ready();
    a.say('one');
    await until(() => a.of('note').length && a.state() === 'idle');
    expect(a.failed()).toBe(true);
    expect(list()[0].failed).toBe(true);
    start({});
    a.say('two');
    await until(() => a.texts().length && a.state() === 'idle');
    expect(a.failed()).toBe(false);
    expect(list()[0].failed).toBe(false);
  });

  it('keeps what was written before it went wrong in its place', async () => {
    const a = page();
    await a.ready();
    a.say('break');
    await until(() => a.of('note').length && a.state() === 'idle');
    expect(a.failed()).toBe(true);
    const b = page();
    await b.ready();
    const kept = b.events.filter((e) => e.n).map((e) => e.text);
    expect(kept).toEqual(['break', 'half', 'It broke']);
  });

  it('is told by the page opened last what Flui lets it do', async () => {
    start({ account: { tokenSource: 'claude.ai' } });
    const old = page();
    await old.ready();
    const last = page(0, 'plans');
    await last.ready();
    last.say('hi');
    await until(() => last.texts().length && last.state() === 'idle');
    process.kill(kept.runningOn(id), 'SIGTERM');
    await until(() => old.state() === 'off' && !kept.runningOn(id));
    old.say('again');
    await until(() => old.state() === 'idle' && last.state() === 'idle');
    last.say('more');
    await until(() => last.texts().includes('re more'));
    expect(last.texts()).toContain('re more');
  });

  it('follows what Flui lets it do, though it was already running', async () => {
    start({ account: { tokenSource: 'claude.ai' } });
    const a = page();
    await a.ready();
    a.say('one');
    await until(() => a.of('note').length && a.state() === 'idle');
    expect(a.of('note')[0].code).toBe('plan');
    a.leave();
    const b = page(0, 'plans');
    await b.ready();
    b.say('two');
    await until(() => b.texts().length && b.state() === 'idle');
    expect(b.texts()).toEqual(['re two']);
    b.leave();
    const c = page();
    await c.ready();
    c.say('three');
    await until(() => c.of('note').length === 2 && c.state() === 'idle');
    expect(heard()).toEqual(['two']);
  });

  it('is not done when it was cut off half way', async () => {
    start({ takes: 60_000 });
    const a = page();
    await a.ready();
    a.say('hi');
    await until(() => a.state() === 'working');
    process.kill(kept.runningOn(id), 'SIGKILL');
    await until(() => a.state() === 'off');
    expect(a.failed()).toBe(true);
    expect(list()[0]).toMatchObject({ state: 'off', failed: true });
  });

  it('is heard of by a page that opened it before it was running', async () => {
    const a = page();
    const b = page();
    await Promise.all([a.ready(), b.ready()]);
    a.say('hi');
    await until(() => b.texts().length);
    expect(b.of('you')).toHaveLength(1);
    expect(b.texts()).toEqual(['re hi']);
  });

  it('does not come back once deleted, whoever still has it open', async () => {
    const a = page();
    await a.ready();
    a.say('hi');
    await until(() => a.texts().length && a.state() === 'idle');
    forget();
    await until(() => a.of('missing').length);
    a.say('again');
    await nap(600);
    expect(heard()).toEqual(['hi']);
    expect(list()).toEqual([]);
    const b = page();
    await until(() => b.of('missing').length);
    expect(b.of('ready')).toEqual([]);
  });

  it('shows both ends of a command too long to show, and says so', async () => {
    const a = page();
    await a.ready();
    a.say('ask');
    const [ask] = await until(() => a.of('ask').length && a.of('ask'));
    expect(ask.detail).toMatch(/^xxx[^]*THE END$/);
    expect(ask.left).toBe(50_007 - 40_000);
  });

  it('is not seen any more when its owner leaves without an answer', async () => {
    const a = page();
    await a.ready();
    a.say('ask');
    await until(() => a.state() === 'asking');
    expect(list()[0]).toMatchObject({ state: 'asking', seen: true });
    a.leave();
    await until(() => list()[0].seen === false);
    expect(list()[0]).toMatchObject({ state: 'asking', seen: false });
  });

  it('is not seen by a page left open behind others', async () => {
    const [a, b] = [page(), page()];
    await Promise.all([a.ready(), b.ready()]);
    b.look(false);
    a.say('ask');
    await until(() => a.state() === 'asking' && b.state() === 'asking');
    a.look(false);
    await until(() => list()[0].seen === false);
    expect(list()[0].seen).toBe(false);
    b.look(true);
    await until(() => list()[0].seen === true);
    expect(list()[0].seen).toBe(true);
  });

  it('starts another when the one it joins is on its way out', async () => {
    const a = page();
    await a.ready();
    // Takes the call and hangs up without a word, as one that is leaving may.
    const socket: string = kept.socketOf(id);
    const pid = socket.replace(/sock$/, 'pid');
    mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
    writeFileSync(pid, String(process.pid));
    const calls: unknown[] = [];
    const leaving = createServer((c) => {
      calls.push(c);
      c.destroy();
    }).listen(socket);
    await until(() => calls.length);
    rmSync(pid, { force: true });
    await new Promise((resolve) => leaving.close(resolve));
    a.say('hi');
    await until(() => a.texts().length);
    expect(a.texts()).toEqual(['re hi']);
  });
});
