import { FindOperator } from 'typeorm';
import { WebSessionService } from './web-session.service';
import { WebSessionEvents } from './web-session.events';
import {
  ProviderRefusedError,
  ProviderSilentError,
} from './sign-in-provider.client';

type Row = Record<string, any>;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = new Date('2027-01-01T12:00:00Z');
const later = (ms: number) => new Date(START.getTime() + ms);

function holds(expected: unknown, actual: any): boolean {
  if (expected instanceof Date) return actual?.getTime() === expected.getTime();
  if (!(expected instanceof FindOperator)) return actual === expected;
  const value = expected.value as any;
  switch (expected.type) {
    case 'isNull':
      return actual === null || actual === undefined;
    case 'not':
      return !holds(value, actual);
    case 'in':
      return value.includes(actual);
    case 'moreThan':
      return actual > value;
    case 'lessThan':
      return actual < value;
    default:
      throw new Error(`unknown ${expected.type}`);
  }
}

class Table {
  rows: Row[] = [];
  private seq = 0;
  private readonly match = (where: Row) =>
    this.rows.filter((r) =>
      Object.entries(where).every(([k, v]) => holds(v, r[k])),
    );
  create = (row: Row) => row;
  save = async (row: Row) => {
    row.id ??= `row-${++this.seq}`;
    this.rows.push({ ...row });
    return row;
  };
  insert = this.save;
  find = async ({ where }: { where: Row }) =>
    this.match(where).map((r) => ({ ...r }));
  findOne = async (o: { where: Row }) => (await this.find(o))[0] ?? null;
  update = async (where: Row, patch: Row) => {
    const hits = this.match(where);
    hits.forEach((r) => Object.assign(r, patch));
    return { affected: hits.length };
  };
  delete = async (where: Row) => {
    const hits = this.match(where);
    this.rows = this.rows.filter((r) => !hits.includes(r));
    return { affected: hits.length };
  };
  /** Only the claim that lets one copy renew. */
  createQueryBuilder() {
    let patch: Row;
    let asked: Row;
    const builder = {
      update: () => builder,
      set: (p: Row) => ((patch = p), builder),
      where: (_sql: string, values: Row) => ((asked = values), builder),
      andWhere: (_sql: string, values: Row) => (
        Object.assign(asked, values),
        builder
      ),
      execute: async () => {
        const row = this.rows.find(
          (r) =>
            r.id === asked.id &&
            !r.endedAt &&
            r.renewedAt.getTime() === asked.renewedAt.getTime() &&
            (!r.renewingUntil || r.renewingUntil < asked.now),
        );
        if (row) Object.assign(row, patch);
        return { affected: row ? 1 : 0 };
      },
    };
    return builder;
  }
}

function build() {
  const sessions = new Table();
  const signIns = new Table();
  const users = new Table();
  users.rows.push({ id: 'ann', email: 'ann@example.com', isAdmin: false });
  const provider = {
    exchange: jest.fn(),
    renew: jest.fn(),
    revoke: jest.fn().mockResolvedValue(undefined),
  };
  let readable = true;
  const encryption = {
    encrypt: (t: string) => `sealed:${Buffer.from(t).toString('base64')}`,
    decrypt: (t: string) => {
      if (!readable) throw new Error('another key');
      return Buffer.from(t.slice(7), 'base64').toString();
    },
  };
  const jwt = {
    sign: (claims: Row) => `signed:${claims.sub}`,
    decode: (token: string) => (token ? JSON.parse(token) : null),
  };
  const events = new WebSessionEvents();
  const ended: string[] = [];
  events.onEnded((id) => ended.push(id));
  const service = new WebSessionService(
    sessions as never,
    signIns as never,
    users as never,
    encryption as never,
    provider as never,
    jwt as never,
    events,
  );
  return {
    service,
    sessions,
    signIns,
    users,
    provider,
    ended,
    loseTheKey: () => (readable = false),
  };
}

const tokens = (name: string, minutes = 60, from = START) => ({
  accessToken: `access-${name}`,
  refreshToken: `refresh-${name}`,
  expiresAt: new Date(from.getTime() + minutes * MINUTE),
});

async function signedIn(minutes = 60) {
  const world = build();
  const opened = await world.service.open({
    userId: 'ann',
    device: 'Safari on iPhone',
    clientId: 'web',
    tokens: tokens('1', minutes),
    now: START,
  });
  return { ...world, ...opened };
}

describe('signing in', () => {
  const start = async (more: Row = {}) => {
    const world = build();
    const url = new URL(
      await world.service.begin({
        issuer: 'https://auth.example.com',
        clientId: 'web',
        redirectUri: 'https://app.example.com/auth/callback',
        returnTo: '/apps/shop',
        browser: 'this-browser',
        now: START,
        ...more,
      }),
    );
    const state = url.searchParams.get('state') as string;
    const nonce = url.searchParams.get('nonce') as string;
    world.provider.exchange.mockResolvedValue({
      ...tokens('1'),
      idToken: JSON.stringify({ nonce }),
    });
    const answer = (over: Row = {}) =>
      world.service.answer({
        state,
        code: 'code',
        browser: 'this-browser',
        now: START,
        ...over,
      });
    return { ...world, url, state, answer };
  };

  it('keeps what proves the answer away from the page and the database', async () => {
    const { url, signIns, state } = await start();
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.search).not.toContain('verifier');
    expect(JSON.stringify(signIns.rows)).not.toContain(state);
    expect(JSON.stringify(signIns.rows)).not.toContain('this-browser');
  });

  it('comes back to the page it left, with the verifier only the API has', async () => {
    const { answer, provider } = await start();
    await expect(answer()).resolves.toMatchObject({ returnTo: '/apps/shop' });
    expect(provider.exchange.mock.calls[0][0].verifier).toHaveLength(43);
  });

  it('takes an answer once', async () => {
    const { answer, provider } = await start();
    await answer();
    await expect(answer()).rejects.toMatchObject({ status: 401 });
    expect(provider.exchange).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another browser', { browser: 'another' }],
    ['a browser that never started', { browser: null }],
    ['a state nobody issued', { state: 'forged' }],
    ['somebody ten minutes late', { now: later(11 * MINUTE) }],
  ])('refuses %s', async (_who, over) => {
    const { answer, provider } = await start();
    await expect(answer(over)).rejects.toMatchObject({ status: 401 });
    expect(provider.exchange).not.toHaveBeenCalled();
  });

  describe('asked again for one thing', () => {
    const said = (nonce: string | null, authTime: Date) => ({
      ...tokens('1'),
      idToken: JSON.stringify({
        nonce,
        sub: 'sub-1',
        auth_time: Math.floor(authTime.getTime() / 1000),
      }),
    });
    const again = async (authTime = later(MINUTE)) => {
      const world = await start({ purpose: 'device', loginHint: 'ann' });
      world.provider.exchange.mockResolvedValue(
        said(world.url.searchParams.get('nonce'), authTime),
      );
      return world;
    };

    it('asks for the password, and for no session', async () => {
      const { url, answer } = await again();
      expect(url.searchParams.get('prompt')).toBe('login');
      expect(url.searchParams.get('login_hint')).toBe('ann');
      expect(url.searchParams.get('scope')).not.toContain('offline_access');
      expect(url.searchParams.get('state')).toMatch(/^device\./);
      await expect(answer({ purpose: 'device' })).resolves.toMatchObject({
        sub: 'sub-1',
      });
    });

    it('cannot open a session, and signing in cannot stand in for it', async () => {
      const device = await again();
      await expect(device.answer()).rejects.toMatchObject({ status: 401 });
      const plain = await start();
      await expect(plain.answer({ purpose: 'device' })).rejects.toMatchObject({
        status: 401,
      });
      expect(device.provider.exchange).not.toHaveBeenCalled();
      expect(plain.provider.exchange).not.toHaveBeenCalled();
    });

    it('refuses an answer that did not ask for the password again', async () => {
      const { answer } = await again(later(-2 * MINUTE));
      await expect(answer({ purpose: 'device' })).rejects.toMatchObject({
        status: 401,
      });
    });
  });

  it('keeps something for a page, gives it once, and not after ten minutes', async () => {
    const { service, signIns } = build();
    const ticket = await service.hold({ token: 't' }, START);
    expect(JSON.stringify(signIns.rows)).not.toContain(ticket);
    await expect(service.held(ticket, false, START)).resolves.toEqual({
      token: 't',
    });
    await expect(
      service.held(ticket, true, later(11 * MINUTE)),
    ).resolves.toBeNull();
    await expect(service.held(ticket, true, START)).resolves.toEqual({
      token: 't',
    });
    await expect(service.held(ticket, true, START)).resolves.toBeNull();
  });

  it('refuses an identity minted for another sign-in', async () => {
    const { answer, provider } = await start();
    provider.exchange.mockResolvedValue({
      ...tokens('1'),
      idToken: JSON.stringify({ nonce: 'another' }),
    });
    await expect(answer()).rejects.toMatchObject({ status: 400 });
  });
});

describe('a session', () => {
  it('keeps neither its value nor a token in the clear', async () => {
    const { sessions, secret } = await signedIn();
    const kept = JSON.stringify(sessions.rows);
    for (const private_ of [secret, 'access-1', 'refresh-1']) {
      expect(kept).not.toContain(private_);
    }
  });

  it('gives the API the token its value stands for', async () => {
    const { service, secret } = await signedIn();
    await expect(service.credentialFor(secret, START)).resolves.toMatchObject({
      state: 'live',
      token: 'access-1',
      userId: 'ann',
    });
    await expect(service.credentialFor('forged', START)).resolves.toEqual({
      state: 'ended',
    });
  });

  it('ends after a week unused and after a month in any case', async () => {
    const { service, secret, sessions } = await signedIn(60 * 24 * 60);
    await expect(
      service.credentialFor(secret, later(7 * DAY)),
    ).resolves.toEqual({ state: 'ended' });
    sessions.rows[0].lastSeenAt = later(30 * DAY - MINUTE);
    await expect(
      service.credentialFor(secret, later(30 * DAY)),
    ).resolves.toEqual({ state: 'ended' });
  });

  it('is renewed once by requests that arrive together', async () => {
    const { service, secret, provider, sessions } = await signedIn();
    const now = later(20 * MINUTE);
    provider.renew.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return tokens('2', 60, now);
    });
    const answers = await Promise.all(
      Array.from({ length: 5 }, () => service.credentialFor(secret, now)),
    );
    expect(provider.renew).toHaveBeenCalledTimes(1);
    expect(answers.map((a) => (a as Row).token).sort()).toEqual([
      'access-1',
      'access-1',
      'access-1',
      'access-1',
      'access-2',
    ]);
    expect(sessions.rows[0].renewingUntil).toBeNull();
  });

  it('waits for the one renewing when its own token is over', async () => {
    const { service, secret, provider } = await signedIn(10);
    const now = later(20 * MINUTE);
    provider.renew.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return tokens('2', 60, now);
    });
    const answers = await Promise.all([
      service.credentialFor(secret, now),
      service.credentialFor(secret, now),
    ]);
    expect(answers.map((a) => (a as Row).token)).toEqual([
      'access-2',
      'access-2',
    ]);
    expect(provider.renew).toHaveBeenCalledTimes(1);
  });

  it('lives through a provider that does not answer, while its token does', async () => {
    const { service, secret, provider } = await signedIn();
    provider.renew.mockRejectedValue(new ProviderSilentError());
    const now = later(20 * MINUTE);
    for (let i = 0; i < 3; i++) {
      await expect(service.credentialFor(secret, now)).resolves.toMatchObject({
        token: 'access-1',
      });
    }
    expect(provider.renew).toHaveBeenCalledTimes(1);
    await expect(
      service.credentialFor(secret, later(61 * MINUTE)),
    ).resolves.toEqual({ state: 'unavailable' });
    provider.renew.mockResolvedValue(tokens('2', 60, later(62 * MINUTE)));
    await expect(
      service.credentialFor(secret, later(62 * MINUTE)),
    ).resolves.toMatchObject({ token: 'access-2' });
  });

  it('ends when the provider says so', async () => {
    const { service, secret, provider, ended, id } = await signedIn();
    provider.renew.mockRejectedValue(new ProviderRefusedError('invalid_grant'));
    await expect(
      service.credentialFor(secret, later(20 * MINUTE)),
    ).resolves.toEqual({ state: 'ended' });
    await new Promise(setImmediate);
    expect(ended).toEqual([id]);
  });

  it('that ends while it is renewed leaves no token behind', async () => {
    const { service, secret, provider, sessions } = await signedIn();
    provider.renew.mockImplementation(async () => {
      await service.end({ userId: 'ann' }, 'blocked');
      return tokens('2');
    });
    await expect(
      service.credentialFor(secret, later(20 * MINUTE)),
    ).resolves.toEqual({ state: 'ended' });
    expect(sessions.rows[0]).toMatchObject({
      accessTokenSealed: null,
      refreshTokenSealed: null,
    });
    expect(provider.revoke).toHaveBeenCalledWith('web', 'refresh-2');
  });

  it('asks to sign in again when the platform key is another one', async () => {
    const { service, secret, loseTheKey } = await signedIn();
    loseTheKey();
    await expect(service.credentialFor(secret, START)).resolves.toEqual({
      state: 'ended',
    });
  });

  it('of a local account follows the account', async () => {
    const world = build();
    const { secret } = await world.service.open({
      userId: 'ann',
      device: 'x',
      now: START,
    });
    await expect(
      world.service.credentialFor(secret, START),
    ).resolves.toMatchObject({ token: 'signed:ann' });
    world.users.rows[0].blockedAt = START;
    await expect(world.service.credentialFor(secret, START)).resolves.toEqual({
      state: 'ended',
    });
  });
});

describe('ending sessions', () => {
  const three = async () => {
    const world = build();
    const open = (userId: string) =>
      world.service.open({ userId, device: 'x', now: START });
    return {
      ...world,
      here: await open('ann'),
      there: await open('ann'),
      bob: await open('bob'),
    };
  };
  const alive = async (service: WebSessionService, ids: string[]) =>
    [...(await service.stillOpen(ids, START))].sort();

  it('leaves this browser and everybody else alone', async () => {
    const { service, here, there, bob } = await three();
    await expect(
      service.end({ userId: 'ann', except: here.id }, 'x'),
    ).resolves.toBe(1);
    expect(await alive(service, [here.id, there.id, bob.id])).toEqual(
      [here.id, bob.id].sort(),
    );
  });

  it("cannot reach somebody else's by its id", async () => {
    const { service, bob } = await three();
    await expect(service.end({ userId: 'ann', id: bob.id }, 'x')).resolves.toBe(
      0,
    );
    expect(await alive(service, [bob.id])).toEqual([bob.id]);
  });

  it('forgets what is over, and nothing that is not', async () => {
    const { service, sessions, here } = await three();
    await service.end({ userId: 'ann', except: here.id }, 'x');
    sessions.rows.find((r) => r.endedAt)!.endedAt = START;
    await service.forget(later(2 * DAY));
    expect(sessions.rows.map((r) => r.userId).sort()).toEqual(['ann', 'bob']);
    await service.forget(later(9 * DAY));
    expect(sessions.rows).toHaveLength(0);
  });
});
