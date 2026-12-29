import type { Socket } from 'socket.io';
import { IdentityRole } from '../entities/user.entity';
import { WsAuthService } from './ws-auth.service';

/** The order an ordinary request reads them in: a page and its terminal must see the same person. */
describe('which sign-in of a browser a socket goes by', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.AUTH_MODE = 'local';
    process.env.FRONTEND_URL = 'https://dash.example';
    process.env.NODE_ENV = 'test';
    delete process.env.FLUI_COOKIE_SECURE;
  });
  afterEach(() => {
    process.env = { ...env };
  });

  const build = (state: 'live' | 'ended' | 'unavailable') => {
    const verifyAsync = jest.fn(async (token: string) => ({
      sub: token,
      email: 'a@example.com',
      role: IdentityRole.USER,
    }));
    return new WsAuthService(
      { get: () => undefined } as never,
      { verifyAsync } as never,
      {
        validateWithRecord: async (key: string) => ({
          user: { userId: key },
          keyId: 'k-1',
        }),
      } as never,
      { findOne: async () => null } as never,
      {
        credentialFor: async () =>
          state === 'live'
            ? { state, token: 'new', sessionId: 's-1', userId: 'u' }
            : { state },
      } as never,
      {} as never,
    );
  };
  const socket = (cookie: string) =>
    ({
      data: {},
      join: jest.fn(),
      handshake: { headers: { cookie, origin: 'https://dash.example' } },
    }) as unknown as Socket;

  it('is the session of the dashboard, though the older cookie is still there', async () => {
    const s = socket('flui_session=old; flui_web=secret');
    expect(await build('live').authenticate(s)).toMatchObject({
      userId: 'new',
    });
    expect(s.data).toEqual({ webSessionId: 's-1' });
  });

  it.each(['flui_session=old', 'flui_session=old; flui_web=over'])(
    'is the older one when no session is live, and says so: %s',
    async (cookie) => {
      const s = socket(cookie);
      expect(await build('ended').authenticate(s)).toMatchObject({
        userId: 'old',
      });
      expect(s.data).toEqual({ olderSignIn: true });
    },
  );

  it('is the older one too while the sign-in service does not answer', async () => {
    const s = socket('flui_session=old; flui_web=secret');
    expect(await build('unavailable').authenticate(s)).toMatchObject({
      userId: 'old',
    });
  });

  it('never takes a key in that cookie for a person who signed in', async () => {
    const s = socket('flui_session=flui_key');
    expect(await build('ended').authenticate(s)).toMatchObject({
      userId: 'flui_key',
    });
    expect(s.data).toEqual({});
    expect(s.join).toHaveBeenCalledTimes(2);
  });

  it('tells a session that is over when there is nothing else', async () => {
    await expect(
      build('ended').authenticate(socket('flui_web=over')),
    ).rejects.toThrow('Session ended');
  });
});
