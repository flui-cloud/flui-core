jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import {
  InstanceDefaults,
  InstanceNetwork,
} from '../core/instance-settings.core';
import { settingsWorld } from '../testing/settings-world';
import {
  AskedSettings,
  SettingsRequest,
  assertMadeSo,
} from './instance-settings.service';
import { codedWords } from '../testing/copy-note-words';

const PERSON = { userId: 'u1' };
const listed = (address: string, ...ports: number[]): InstanceNetwork => ({
  mode: 'listed',
  addresses: [
    {
      address,
      ports: (ports.length ? ports : [5432]).map((port) => ({
        port,
        protocol: 'TCP' as const,
      })),
    },
  ],
});
const world = () => {
  const { place, settings } = settingsWorld();
  const resolve = (
    asked: AskedSettings,
    more: Partial<SettingsRequest> = {},
    user: object = PERSON,
  ) =>
    settings.resolve(user as never, {
      clusterId: 'c1',
      asked,
      defaults: null,
      via: 'dashboard',
      realData: false,
      fork: false,
      carriesKeys: false,
      shares: [],
      ...more,
    });
  return { place, resolve };
};
const KEPT: Array<[string, Partial<SettingsRequest>, string]> = [
  ['data of the original', { realData: true }, 'it holds data of the original'],
  ['code of another repository', { fork: true }, 'code of another repository'],
  ['a key of the original', { carriesKeys: true }, 'a key of the original'],
];

describe('the settings of a new instance', () => {
  it('are nothing when nobody chose, so it is as it always was', async () => {
    const { resolve } = world();
    expect(await resolve({})).toEqual({ noted: [] });
    expect(await resolve({ signIn: true })).toEqual({ noted: [] });
    for (const only of [{ realData: true }, { fork: true }]) {
      expect(await resolve({}, only)).toEqual({ noted: [] });
    }
  });

  it('are what is asked for, else what its stack says', async () => {
    const { resolve } = world();
    const defaults: InstanceDefaults = {
      network: listed('198.51.100.7'),
      signIn: false,
    };
    expect(await resolve({}, { defaults })).toEqual({
      settings: { network: listed('198.51.100.7/32'), signIn: false },
      noted: [],
    });
    expect(
      await resolve({ network: { mode: 'open' }, signIn: true }, { defaults }),
    ).toEqual({ settings: { network: { mode: 'open' } }, noted: [] });
  });

  describe('that shares applications with its stack', () => {
    const shares = ['"mail" of the original'];
    const defaults: InstanceDefaults = { signIn: false };

    it('ask for a sign-in though its stack opens the others, and say why', async () => {
      const { resolve } = world();
      for (const more of [{}, { via: 'mcp' as const }]) {
        const { settings, noted } = await resolve(
          {},
          { defaults, shares, ...more },
        );
        expect(settings).toBeUndefined();
        expect(codedWords(noted)).toEqual([
          expect.stringMatching(/ask for a sign-in.*"mail" of the original/),
        ]);
      }
    });

    it('open it when that is asked for, and name them', async () => {
      const { resolve } = world();
      expect(await resolve({ signIn: false }, { shares })).toEqual({
        settings: { signIn: false, through: shares },
        noted: [
          {
            code: 'used_by_anybody',
            message:
              'Anybody who opens it uses "mail" of the original through it.',
          },
        ],
      });
      expect(await resolve({ signIn: true }, { defaults, shares })).toEqual({
        noted: [],
      });
    });
  });

  describe.each(KEPT)('with %s', (_name, what, reason) => {
    it.each(['open', 'listed'] as const)(
      'refuse the network %s and say why',
      async (mode) => {
        const network = mode === 'open' ? { mode } : listed('198.51.100.7');
        await expect(world().resolve({ network }, what)).rejects.toMatchObject({
          response: {
            code: 'STACK_INSTANCE_NETWORK',
            message: expect.stringContaining(reason),
          },
        });
      },
    );

    it('refuse addresses without a sign-in and say why', async () => {
      await expect(
        world().resolve({ signIn: false }, what),
      ).rejects.toMatchObject({
        response: {
          code: 'STACK_INSTANCE_OPEN',
          message: expect.stringContaining(reason),
        },
      });
    });

    it('are closed though its stack says otherwise, and it is said', async () => {
      const { settings, noted } = await world().resolve(
        {},
        { ...what, defaults: { network: { mode: 'open' }, signIn: false } },
      );
      expect(settings?.signIn).toBeUndefined();
      expect(settings?.network?.mode ?? 'closed').toBe('closed');
      expect(noted).toHaveLength(2);
      expect(codedWords(noted).join()).toContain(reason);
    });

    it('may be asked closed', async () => {
      expect(
        await world().resolve({ network: { mode: 'closed' } }, what),
      ).toEqual({ settings: { network: { mode: 'closed' } }, noted: [] });
    });
  });

  it('close one that is given a key though nobody said anything of the network', async () => {
    expect(await world().resolve({}, { carriesKeys: true })).toEqual({
      settings: { network: { mode: 'closed' } },
      noted: [],
    });
  });
});

describe('a list of addresses', () => {
  const refusal = async (
    network: InstanceNetwork,
    user: object = PERSON,
    w = world(),
  ): Promise<string> =>
    w.resolve({ network }, {}, user).then(
      () => '',
      (e: Error) => e.message,
    );

  it.each([
    ['db.example.com', 'A name cannot be listed'],
    ['2001:db8::1', 'not an IPv4 address'],
    ['198.51.100.7/33', 'not an IPv4 address'],
    ['198.51.100.7/24', 'Write 198.51.100.0/24'],
    ['0.0.0.0/0', 'so wide'],
    ['10.42.1.1', 'the network of a cluster'],
    ['198.51.100.200', 'a server of this Flui installation'],
    ['198.51.100.0/24', 'a server of this Flui installation'],
  ])('refuses %s', async (address, why) => {
    const w = world();
    w.place.managers.add('u1');
    expect(await refusal(listed(address), PERSON, w)).toContain(why);
  });

  it('refuses an empty one, and addresses that go with nothing', async () => {
    expect(await refusal({ mode: 'listed' })).toContain('at least one');
    expect(
      await refusal({ ...listed('198.51.100.7'), mode: 'closed' }),
    ).toContain('only with');
  });

  it('refuses a port the cluster closed', async () => {
    const w = world();
    w.place.policy = { ports: [{ port: 443, protocol: 'TCP' }] };
    expect(await refusal(listed('198.51.100.7', 5432), PERSON, w)).toContain(
      'port 5432',
    );
    expect(await refusal(listed('198.51.100.7', 443), PERSON, w)).toBe('');
  });

  it('takes a private address only from somebody who manages the cluster itself', async () => {
    const w = world();
    const own = listed('192.168.40.10');
    expect(await refusal(own, PERSON, w)).toContain('a private address');
    w.place.managers.add('u1');
    expect(await refusal(own, PERSON, w)).toBe('');
    for (const limit of [
      { temporaryInstancesOnly: true },
      { projectIds: ['p1'] },
    ]) {
      expect(await refusal(own, { ...PERSON, ...limit }, w)).toContain(
        'a private address',
      );
    }
  });

  it('is held to all of it when it comes from the stack', async () => {
    const { resolve, place } = world();
    const defaults = { network: listed('192.0.2.10') };
    await resolve({}, { defaults });
    place.servers.push('192.0.2.10');
    await expect(resolve({}, { defaults })).rejects.toThrow('a server of');
    await expect(
      resolve({}, { defaults: { network: listed('192.168.40.10') } }),
    ).rejects.toThrow('a private address');
  });
});

describe('addresses without a sign-in', () => {
  const limited = { ...PERSON, temporaryInstancesOnly: true };

  it('are not for a key limited to temporary instances, asked for or by the stack', async () => {
    const { resolve } = world();
    await expect(resolve({ signIn: false }, {}, limited)).rejects.toMatchObject(
      {
        status: 403,
      },
    );
    const defaults = { signIn: false };
    await expect(resolve({}, { defaults }, limited)).rejects.toMatchObject({
      status: 403,
    });
    expect(await resolve({ signIn: true }, { defaults }, limited)).toEqual({
      noted: [],
    });
  });

  it('are never what an agent gets without saying so', async () => {
    const { resolve } = world();
    const by = { via: 'mcp' as const, defaults: { signIn: false } };
    await expect(resolve({}, by)).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_OPEN' },
    });
    expect(await resolve({ signIn: true }, by)).toEqual({ noted: [] });
    expect(await resolve({ signIn: false }, by)).toEqual({
      settings: { signIn: false },
      noted: [],
    });
  });
});

describe('asked again with the same key', () => {
  const there = (settings: object | null) =>
    ({ code: 'c0d3x1', settings, origin: {}, versions: [] }) as never;

  it('gives the same one back when nothing else is said', () => {
    for (const settings of [
      null,
      { signIn: false },
      { network: listed('192.0.2.1') },
    ]) {
      expect(() => assertMadeSo(there(settings), {})).not.toThrow();
    }
    expect(() =>
      assertMadeSo(there(null), { network: { mode: 'open' }, signIn: true }),
    ).not.toThrow();
  });

  it('refuses rather than hand over one made otherwise', () => {
    expect(() =>
      assertMadeSo(there(null), { network: { mode: 'closed' } }),
    ).toThrow('another network');
    expect(() => assertMadeSo(there(null), { signIn: false })).toThrow(
      'ask for a sign-in',
    );
    expect(() =>
      assertMadeSo(there({ signIn: false }), { signIn: true }),
    ).toThrow('anybody can open');
  });
});
