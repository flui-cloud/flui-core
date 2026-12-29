import { WorkspaceChatGateway } from './workspace-chat.gateway';

jest.mock('@kubernetes/client-node', () => ({}));

const WS = '7751f9a9-b686-4adf-a01a-ac31af6f9d66';
const CHAT = '0b4c1f7e-51a3-4b7e-9a53-3f1c9c6a2d10';
const ADA = { userId: 'ada', email: 'ada@example.test' };

function bench() {
  const line = { send: jest.fn(), resume: jest.fn(), close: jest.fn() };
  const row = { id: WS, status: 'running', reason: null };
  let out: { data(text: string): boolean; end(): void };
  const chats = {
    open: jest.fn(async (_w, _wanted, listener) => {
      out = listener;
      return line;
    }),
  };
  const lifecycle = {
    takeUp: jest.fn().mockResolvedValue(undefined),
    renew: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const gateway = new WorkspaceChatGateway(
    {} as never,
    { opened: async () => row, owned: async () => row } as never,
    lifecycle as never,
    chats as never,
    audit as never,
  );
  const heard: [string, any, (() => void)?][] = [];
  const socket = (data: object = { user: ADA, webSessionId: 's' }) =>
    ({
      id: 'sock',
      connected: true,
      data,
      emit: (name: string, body: unknown, done?: () => void) =>
        heard.push([name, body, done]),
    }) as never;
  const of = (name: string) => heard.filter(([n]) => n === name);
  return { gateway, line, chats, lifecycle, audit, socket, of, out: () => out };
}

const open = { workspaceId: WS, chat: CHAT, agent: 'claude' };

describe('WorkspaceChatGateway', () => {
  let b: ReturnType<typeof bench>;
  beforeEach(() => (b = bench()));
  afterEach(() => b.gateway.handleDisconnect(b.socket()));

  it('turns away a key or an agent', async () => {
    await b.gateway.open(b.socket({ user: ADA }), open);
    expect(b.of('refused')).toHaveLength(1);
    expect(b.chats.open).not.toHaveBeenCalled();
  });

  it('opens a known agent in a folder of the Workspace, and writes it down', async () => {
    await b.gateway.open(b.socket(), {
      ...open,
      agent: 'bash',
      folder: '/work/../etc',
      after: -4,
    });
    expect(b.chats.open.mock.calls[0][1]).toEqual({
      id: CHAT,
      after: 0,
      agent: null,
      folder: '/work',
    });
    expect(b.of('opened')).toHaveLength(1);
    expect(b.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'workspace conversation opened' }),
    );
  });

  it('turns the Workspace on only for a person', async () => {
    await b.gateway.open(b.socket(), open);
    await b.gateway.open(b.socket(), { ...open, wake: false });
    expect(b.lifecycle.takeUp.mock.calls.map(([, , wake]) => wake)).toEqual([
      true,
      false,
    ]);
  });

  it('opens nothing under a name that is not one', async () => {
    await b.gateway.open(b.socket(), { ...open, chat: '../x' });
    expect(b.of('refused')).toHaveLength(1);
    expect(b.chats.open).not.toHaveBeenCalled();
    expect(b.lifecycle.release).toHaveBeenCalledTimes(1);
  });

  it('passes on whole lines, however they are cut, and only what is known', async () => {
    await b.gateway.open(b.socket(), open);
    b.out().data('{"type":"state","sta');
    expect(b.of('events')).toHaveLength(0);
    b.out().data(
      'te":"idle"}\nrubbish\n{"type":"text","id":"t","text":"hi"}\n',
    );
    expect(b.of('events').map(([, e]) => e)).toEqual([
      [
        { type: 'state', state: 'idle' },
        { type: 'text', id: 't', text: 'hi' },
      ],
    ]);
  });

  it('tells the agent what its owner wrote, and nothing that is not that', async () => {
    expect(b.gateway.say(b.socket(), { id: CHAT, text: 'early' })).toBe(false);
    await b.gateway.open(b.socket(), open);
    expect(b.gateway.say(b.socket(), { id: CHAT, text: 'hi' })).toBe(true);
    expect(b.gateway.say(b.socket(), 'hi')).toBe(false);
    const tooLong = { id: CHAT, text: 'x'.repeat(70_000) };
    expect(b.gateway.say(b.socket(), tooLong)).toBe(false);
    b.gateway.stop(b.socket());
    expect(b.line.send.mock.calls).toEqual([
      [{ do: 'say', id: CHAT, text: 'hi' }],
      [{ do: 'stop' }],
    ]);
  });

  it('waits for a page that cannot keep up', async () => {
    await b.gateway.open(b.socket(), open);
    const flood = `${JSON.stringify({ type: 'text', id: 't', text: 'x'.repeat(150_000) })}\n`;
    expect(b.out().data(flood)).toBe(true);
    expect(b.out().data(flood)).toBe(false);
    b.of('events').forEach(([, , done]) => done?.());
    expect(b.line.resume).toHaveBeenCalledTimes(1);
  });

  it('lets go once when the page leaves', async () => {
    await b.gateway.open(b.socket(), open);
    await b.gateway.handleDisconnect(b.socket());
    expect(b.line.close).toHaveBeenCalledTimes(1);
    expect(b.lifecycle.release).toHaveBeenCalledTimes(1);
  });
});
