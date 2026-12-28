jest.mock('@kubernetes/client-node', () => ({}));

import type { AddressInfo } from 'node:net';
import { createServer, Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { accessGrantsChanged } from '../../iam/services/access-grants-changed';
import { WebSessionController } from '../controllers/web-session.controller';
import { LiveSocketsService } from './live-sockets.service';
import { WebSessionEvents } from './web-session.events';
import {
  RequestWithWebSession,
  WEB_SESSION,
  WebSessionMiddleware,
} from './web-session.middleware';
import {
  ProviderRefusedError,
  ProviderSilentError,
  SignInProviderClient,
} from './sign-in-provider.client';

const DASHBOARD = 'http://localhost:4200';

describe('the cookie on a request', () => {
  const credentialFor = jest.fn();
  const middleware = new WebSessionMiddleware({ credentialFor } as never);
  const pass = async (headers: Record<string, string>) => {
    const req = { headers } as unknown as RequestWithWebSession;
    const next = jest.fn();
    await middleware.use(req, {} as never, next);
    expect(next).toHaveBeenCalledTimes(1);
    return req;
  };
  beforeEach(() => {
    credentialFor.mockReset().mockResolvedValue({
      state: 'live',
      token: 'real',
      sessionId: 's1',
      userId: 'ann',
    });
  });

  it('from the dashboard becomes the bearer the API checks', async () => {
    const req = await pass({ cookie: 'flui_web=x', origin: DASHBOARD });
    expect(req.headers.authorization).toBe('Bearer real');
    expect(req[WEB_SESSION]).toEqual({ state: 'live', sessionId: 's1' });
  });

  it.each([
    ['another application on the same domain', { origin: 'https://shop.test' }],
    ['a link or an image, which name no origin', {}],
  ])('from %s is as if it were not there', async (_label, headers) => {
    const req = await pass({ cookie: 'flui_web=x', ...headers });
    expect(req.headers.authorization).toBeUndefined();
    expect(credentialFor).not.toHaveBeenCalled();
  });

  it('gives way to a credential the caller sent', async () => {
    const req = await pass({
      cookie: 'flui_web=x',
      origin: DASHBOARD,
      authorization: 'Bearer flui_key',
    });
    expect(req.headers.authorization).toBe('Bearer flui_key');
    expect(credentialFor).not.toHaveBeenCalled();
  });

  it('says it cannot tell when the database does not answer', async () => {
    credentialFor.mockRejectedValue(new Error('down'));
    const req = await pass({ cookie: 'flui_web=x', origin: DASHBOARD });
    expect(req[WEB_SESSION]).toEqual({ state: 'unavailable' });
  });
});

describe('the sign-in routes', () => {
  const build = (authMode = 'oidc') => {
    const sessions = {
      begin: jest.fn().mockResolvedValue('https://auth.test/authorize'),
      answer: jest.fn().mockResolvedValue({
        tokens: { accessToken: 'real' },
        clientId: 'web',
        returnTo: '/apps/shop',
      }),
      open: jest.fn().mockResolvedValue({
        id: 's2',
        secret: 'new-secret',
        expiresAt: new Date(),
      }),
      endBySecret: jest.fn(),
    };
    const controller = new WebSessionController(
      sessions as never,
      { verify: jest.fn().mockResolvedValue({ id: 'ann' }) } as never,
      {
        getPublicOidcConfig: async () => ({
          authMode,
          issuer: 'https://auth.test/',
          clientId: 'web',
        }),
      } as never,
      { oidcPayload: async () => ({ sub: 'a' }) } as never,
      { validate: async () => ({ userId: 'ann' }) } as never,
    );
    const res = { cookie: jest.fn(), clearCookie: jest.fn() };
    return { controller, sessions, res };
  };
  const req = (headers: Record<string, string> = {}) =>
    ({ headers: { origin: DASHBOARD, ...headers } }) as never;

  it('answer the dashboard only', async () => {
    const { controller, res } = build();
    const other = { headers: { origin: 'https://shop.test' } } as never;
    for (const call of [
      controller.start(other, {}, res as never),
      controller.finish(other, { state: 's', code: 'c' }, res as never),
      controller.password(other, {} as never, res as never),
      controller.end(other, res as never),
    ]) {
      await expect(call).rejects.toMatchObject({ status: 403 });
    }
    expect(res.cookie).not.toHaveBeenCalled();
  });

  it('never hand a token or the session value to the page', async () => {
    const { controller, res, sessions } = build();
    const answer = await controller.finish(
      req({ cookie: 'flui_web=old; flui_sign_in=b' }),
      { state: 's', code: 'c' },
      res as never,
    );
    expect(answer).toEqual({ returnTo: '/apps/shop' });
    expect(res.cookie).toHaveBeenCalledWith(
      'flui_web',
      'new-secret',
      expect.objectContaining({
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
      }),
    );
    expect(sessions.endBySecret).toHaveBeenCalledWith('old', 'replaced');
  });

  it('leave the identity provider too when signing out, with no token in the address', async () => {
    const { controller, res, sessions } = build();
    const { url } = await controller.end(
      req({ cookie: 'flui_web=old' }),
      res as never,
    );
    expect(sessions.endBySecret).toHaveBeenCalledWith('old', 'signed-out');
    expect(res.clearCookie).toHaveBeenCalled();
    expect(url).toMatch(/^https:\/\/auth\.test\/oidc\/v1\/end_session\?/);
    expect(url).not.toContain('id_token');
  });

  it('keep each way of signing in to the installations that use it', async () => {
    await expect(
      build('local').controller.start(req(), {}, {} as never),
    ).rejects.toMatchObject({ status: 501 });
    await expect(
      build().controller.password(req(), {} as never, {} as never),
    ).rejects.toMatchObject({ status: 501 });
  });
});

describe('connections that outlive a request', () => {
  const build = () => {
    const events = new WebSessionEvents();
    const sessions = {
      end: jest.fn().mockResolvedValue(1),
      stillOpen: jest.fn().mockResolvedValue(new Set()),
    };
    const sockets = new LiveSocketsService(events, sessions as never);
    sockets.onModuleInit();
    const closed: string[] = [];
    const namespace = {
      sockets: new Map(),
      on: (_e: string, listener: (s: unknown) => void) => (connect = listener),
      in: (room: string) => ({
        disconnectSockets: () => {
          for (const [id, s] of namespace.sockets) {
            if (s.rooms.has(room)) closed.push(id);
          }
        },
      }),
    } as any;
    let connect = (_socket: unknown): void => undefined;
    sockets.watch(namespace);
    const open = (id: string, data: Record<string, unknown>) => {
      const socket = {
        rooms: new Set<string>(),
        data,
        join(room: string) {
          this.rooms.add(room);
        },
        disconnect: () => closed.push(id),
      };
      namespace.sockets.set(id, socket);
      connect(socket);
    };
    open('phone', {
      user: { userId: 'ann', email: 'ann@example.com' },
      webSessionId: 's1',
    });
    open('laptop', {
      user: { userId: 'ann', email: 'ann@example.com' },
      webSessionId: 's2',
    });
    open('cli', { user: { userId: 'ann', email: 'ann@example.com' } });
    open('bob', { user: { userId: 'bob', email: 'bob@example.com' } });
    return { sockets, events, sessions, closed };
  };

  it('close with their session and leave the others open', async () => {
    const { events, closed } = build();
    events.ended('s1');
    await new Promise(setImmediate);
    expect(closed).toEqual(['phone']);
  });

  it('all close when the person is blocked, keys included', async () => {
    const { sockets, sessions, closed } = build();
    await sockets.signOutEverywhere('ann', 'blocked');
    expect(sessions.end).toHaveBeenCalledWith({ userId: 'ann' }, 'blocked');
    expect(closed.sort()).toEqual(['cli', 'laptop', 'phone']);
  });

  it('close for whoever a grant names, by email or by id, and for nobody else', () => {
    const { closed } = build();
    accessGrantsChanged();
    expect(closed).toEqual([]);
    accessGrantsChanged(['ann@example.com']);
    expect(closed.sort()).toEqual(['cli', 'laptop', 'phone']);
  });

  it('are checked again now and then', async () => {
    const { sockets, sessions, closed } = build();
    sessions.stillOpen.mockResolvedValue(new Set(['s2']));
    await sockets.look();
    expect(closed).toEqual(['phone']);
  });

  it('are checked on every channel, the one that is the whole server included', async () => {
    const sessions = { stillOpen: jest.fn().mockResolvedValue(new Set()) };
    const live = new LiveSocketsService(
      new WebSessionEvents(),
      sessions as never,
    );
    const server = new Server();
    const closed: string[] = [];
    for (const [channel, id] of [
      [server.sockets, 'terminal'],
      [server.of('/user'), 'events'],
    ] as const) {
      channel.sockets.set(id, {
        data: { webSessionId: id },
        disconnect: () => closed.push(id),
      } as never);
    }
    live.watch(server);
    live.watch(server.of('/user'));
    await live.look();
    expect(closed.sort()).toEqual(['events', 'terminal']);
  });
});

describe('the identity provider', () => {
  let server: HttpServer;
  let status = 200;
  let body: unknown;
  let sent = '';
  const before = process.env.OIDC_PROVIDER_ADMIN_URL;
  beforeAll(async () => {
    server = createServer((req, res) => {
      sent = '';
      req.on('data', (c) => (sent += c));
      req.on('end', () => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((up) => server.listen(0, '127.0.0.1', up));
  });
  afterAll(async () => {
    if (before === undefined) delete process.env.OIDC_PROVIDER_ADMIN_URL;
    else process.env.OIDC_PROVIDER_ADMIN_URL = before;
    await new Promise((down) => server.close(down));
  });

  const client = () => {
    const { port } = server.address() as AddressInfo;
    process.env.OIDC_PROVIDER_ADMIN_URL = `http://127.0.0.1:${port}`;
    return new SignInProviderClient();
  };

  it('tells a no from a silence', async () => {
    status = 400;
    body = { error: 'invalid_grant' };
    await expect(client().renew('web', 'r')).rejects.toBeInstanceOf(
      ProviderRefusedError,
    );
    status = 503;
    const silent = await client()
      .renew('web', 'secret-refresh')
      .catch((e: Error) => e);
    expect(silent).toBeInstanceOf(ProviderSilentError);
    expect(JSON.stringify(silent) + String(silent)).not.toContain(
      'secret-refresh',
    );
  });

  it('is sent the verifier and answers with tokens', async () => {
    status = 200;
    body = { access_token: 'a', refresh_token: 'r', expires_in: 60 };
    const got = await client().exchange({
      clientId: 'web',
      code: 'c',
      verifier: 'v',
      redirectUri: 'https://app.test/auth/callback',
    });
    expect(got).toMatchObject({ accessToken: 'a', refreshToken: 'r' });
    expect(new URLSearchParams(sent).get('code_verifier')).toBe('v');
  });
});
