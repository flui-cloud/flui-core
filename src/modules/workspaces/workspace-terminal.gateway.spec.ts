import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { WorkspaceTerminalGateway } from './workspace-terminal.gateway';

jest.mock('@kubernetes/client-node', () => ({}));

const WS = '7751f9a9-b686-4adf-a01a-ac31af6f9d66';
const CLAUDE =
  'command -v claude >/dev/null || workspace-client install claude && claude';
const ADA = { userId: 'ada', email: 'ada@example.test' };

function bench(status = 'running') {
  const terminal = {
    write: jest.fn(),
    resize: jest.fn(),
    close: jest.fn(),
    resume: jest.fn(),
  };
  const row = { id: WS, status, reason: null };
  const workspaces = {
    opened: jest.fn().mockResolvedValue(row),
    owned: jest.fn().mockResolvedValue(row),
    reachesFlui: jest.fn().mockResolvedValue(false),
  };
  const lifecycle = {
    takeUp: jest.fn().mockResolvedValue(undefined),
    renew: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
  };
  let out: { data(text: string): boolean; end(): void };
  const runtime = {
    openTerminal: jest.fn(async (_w, _c, _s, listener) => {
      out = listener;
      return terminal;
    }),
    atRest: jest.fn().mockResolvedValue(false),
    typeAt: jest.fn().mockResolvedValue(undefined),
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const gateway = new WorkspaceTerminalGateway(
    {} as never,
    workspaces as never,
    lifecycle as never,
    runtime as never,
    audit as never,
  );
  const said: [string, unknown, (() => void) | undefined][] = [];
  const socket = (data: object = { user: ADA, webSessionId: 's' }) =>
    ({
      id: 'sock',
      connected: true,
      data,
      emit: (name: string, body: unknown, done?: () => void) =>
        said.push([name, body, done]),
    }) as never;
  const heard = (name: string) => said.filter(([n]) => n === name);
  return {
    gateway,
    terminal,
    workspaces,
    lifecycle,
    runtime,
    audit,
    socket,
    heard,
    out: () => out,
  };
}

describe('WorkspaceTerminalGateway', () => {
  const benches: ReturnType<typeof bench>[] = [];
  const made = (status?: string) => {
    const b = bench(status);
    benches.push(b);
    return b;
  };
  afterEach(async () => {
    for (const b of benches.splice(0))
      await b.gateway.handleDisconnect(b.socket());
  });

  it('turns away whoever is not signed in on a page, a key included', async () => {
    for (const data of [{}, { user: ADA }, { webSessionId: 's' }]) {
      const b = made();
      await b.gateway.open(b.socket(data), { workspaceId: WS });
      expect(b.heard('refused')).toHaveLength(1);
      expect(b.workspaces.opened).not.toHaveBeenCalled();
      expect(b.lifecycle.takeUp).not.toHaveBeenCalled();
    }
  });

  it('asks a person signed in the older way to sign in again', async () => {
    const b = made();
    await b.gateway.open(b.socket({ user: ADA, olderSignIn: true }), {
      workspaceId: WS,
    });
    expect(b.heard('refused')[0][1]).toMatchObject({ code: 'SIGN_IN_AGAIN' });
    expect(b.workspaces.opened).not.toHaveBeenCalled();
  });

  it.each([
    new NotFoundException('Workspace not found'),
    new ForbiddenException('No longer'),
  ])('turns nothing on for somebody refused: %s', async (error) => {
    const b = made();
    b.workspaces.opened.mockRejectedValue(error);
    await b.gateway.open(b.socket(), { workspaceId: WS });
    expect(b.heard('refused')[0][1]).toMatchObject({ message: error.message });
    expect(b.lifecycle.takeUp).not.toHaveBeenCalled();
    expect(b.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'refused' }),
    );
  });

  it('takes no command from the page: only a known program, by name', async () => {
    const b = made();
    await b.gateway.open(b.socket(), {
      workspaceId: WS,
      terminal: 'x; rm -rf /',
      folder: '/work/../home/dev',
      opening: { do: 'run', agent: 'claude; id' },
    });
    expect(b.runtime.openTerminal.mock.calls[0][1]).toEqual([
      'workspace-terminal',
      'main',
      '/work',
      '',
      'sock',
    ]);
  });

  it('starts the program that was asked for by name', async () => {
    const b = made();
    await b.gateway.open(b.socket(), {
      workspaceId: WS,
      terminal: 'claude-shop',
      folder: '/work/shop',
      opening: { do: 'run', agent: 'claude' },
      cols: 9_999,
      rows: -1,
    });
    expect(b.runtime.openTerminal.mock.calls[0].slice(1, 3)).toEqual([
      [
        'workspace-terminal',
        'claude-shop',
        '/work/shop',
        `set -m; ${CLAUDE}`,
        'sock',
      ],
      { cols: 500, rows: 5 },
    ]);
    expect(b.heard('opened')).toHaveLength(1);
  });

  const start = { terminal: 'claude', opening: { do: 'run', agent: 'claude' } };

  it('starts an agent that had ended again, at the prompt it left', async () => {
    const b = made();
    b.runtime.atRest.mockResolvedValue(true);
    await b.gateway.open(b.socket(), { workspaceId: WS, ...start });
    expect(b.runtime.typeAt.mock.calls[0].slice(1)).toEqual(['claude', CLAUDE]);
  });

  it('types nothing where something runs, or where it cannot be told', async () => {
    const b = made();
    await b.gateway.open(b.socket(), { workspaceId: WS, ...start });
    expect(b.runtime.typeAt).not.toHaveBeenCalled();
    expect(b.heard('opened')).toHaveLength(1);
  });

  it('types nothing when the page only comes back to a terminal', async () => {
    const b = made();
    b.runtime.atRest.mockResolvedValue(true);
    await b.gateway.open(b.socket(), { workspaceId: WS, terminal: 'claude' });
    expect(b.runtime.typeAt).not.toHaveBeenCalled();
  });

  it('hands Claude Code the way to Flui only where there is a key for it', async () => {
    const b = made();
    b.workspaces.reachesFlui.mockResolvedValue(true);
    await b.gateway.open(b.socket(), { workspaceId: WS, ...start });
    const command: string = b.runtime.openTerminal.mock.calls[0][1][3];
    expect(command).toContain('--mcp-config');
    expect(command).not.toContain("'");
  });

  it('passes what is typed to its own terminal only, and nothing outsized', async () => {
    const b = made();
    b.gateway.input(b.socket(), 'early');
    await b.gateway.open(b.socket(), { workspaceId: WS });
    b.gateway.input(b.socket(), 'ls\r');
    b.gateway.input(b.socket(), { evil: true });
    b.gateway.input(b.socket(), 'x'.repeat(64 * 1024 + 1));
    expect(b.terminal.write.mock.calls).toEqual([['ls\r']]);
  });

  it('waits for a page that cannot keep up', async () => {
    const b = made();
    await b.gateway.open(b.socket(), { workspaceId: WS });
    const flood = 'x'.repeat(200 * 1024);
    expect(b.out().data(flood)).toBe(true);
    expect(b.out().data(flood)).toBe(false);
    b.heard('data').forEach(([, , done]) => done?.());
    expect(b.terminal.resume).toHaveBeenCalledTimes(1);
  });

  it('lets go of the Workspace once when the page leaves', async () => {
    const b = made();
    await b.gateway.open(b.socket(), { workspaceId: WS });
    await b.gateway.handleDisconnect(b.socket());
    await b.gateway.handleDisconnect(b.socket());
    expect(b.terminal.close).toHaveBeenCalledTimes(1);
    expect(b.lifecycle.release).toHaveBeenCalledTimes(1);
    b.gateway.input(b.socket(), 'late');
    expect(b.terminal.write).not.toHaveBeenCalled();
  });

  it('says it when the Workspace does not start, and opens nothing', async () => {
    const b = made('failed');
    await b.gateway.open(b.socket(), { workspaceId: WS });
    expect(b.heard('state')[0][1]).toEqual({ status: 'failed', reason: null });
    expect(b.runtime.openTerminal).not.toHaveBeenCalled();
    expect(b.lifecycle.release).toHaveBeenCalledTimes(1);
  });

  it('opens one at a time, so that none is lost from sight', async () => {
    const b = made();
    await b.gateway.open(b.socket(), { workspaceId: WS });
    for (let i = 0; i < 20; i++) {
      await Promise.all([
        b.gateway.open(b.socket(), { workspaceId: WS }),
        b.gateway.open(b.socket(), { workspaceId: WS }),
      ]);
    }
    await b.gateway.handleDisconnect(b.socket());
    expect(b.terminal.close).toHaveBeenCalledTimes(
      b.runtime.openTerminal.mock.calls.length,
    );
  });

  it('lets go when the page left while it was being opened', async () => {
    const b = made();
    await b.gateway.open(
      { ...(b.socket() as object), connected: false } as never,
      { workspaceId: WS },
    );
    expect(b.runtime.openTerminal).not.toHaveBeenCalled();
    expect(b.lifecycle.release).toHaveBeenCalledTimes(1);
  });

  it('neither looks up nor writes down what is not a Workspace', async () => {
    const b = made();
    await b.gateway.open(b.socket(), { workspaceId: 'x'.repeat(100_000) });
    expect(b.heard('refused')).toHaveLength(1);
    expect(b.workspaces.opened).not.toHaveBeenCalled();
    expect(b.audit.record).not.toHaveBeenCalled();
  });

  it('stops somebody who opens more and more', async () => {
    const b = made();
    const sockets = Array.from(
      { length: 25 },
      (_, i) => ({ ...(b.socket() as object), id: `s${i}` }) as never,
    );
    for (const socket of sockets) {
      await b.gateway.open(socket, { workspaceId: WS });
    }
    expect(b.runtime.openTerminal).toHaveBeenCalledTimes(20);
    expect(b.heard('refused')).toHaveLength(5);
    for (const socket of sockets) await b.gateway.handleDisconnect(socket);
  });
});
