import {
  InstanceSettings,
  asksToOpen,
  chosenNetwork,
  closedBecause,
  keptIn,
  networkMeans,
  networkNow,
  opensToAnybody,
  sameNetwork,
  sharedThrough,
  usedThrough,
} from './instance-settings.core';

const made = (settings: InstanceSettings | null, more: object = {}) =>
  ({ settings, realData: null, origin: {}, versions: [], ...more }) as never;
const REAL = { realData: { by: 'u1' } };
const FORK = { origin: { pullRequest: { fork: true } } };
const PULLED = { versions: [{ from: 'pull_request' }] };

describe('what is used through one that anybody can open', () => {
  it('is what it shares, of the original or chosen in its place', () => {
    const shared = [{ name: 'mail' }, { name: 'auth' }, { name: 'pay' }];
    const through = sharedThrough(shared, [
      { name: 'auth', applicationId: 'a' },
      { name: 'other', address: 'x.example.org' },
    ]);
    expect(through).toEqual([
      '"mail" of the original',
      'what was chosen for "auth"',
      '"pay" of the original',
    ]);
    expect(usedThrough(through)).toBe(
      'Anybody who opens it uses "mail" of the original, what was chosen for "auth" and "pay" of the original through it.',
    );
    expect(sharedThrough([], undefined)).toEqual([]);
  });
});

describe('what an instance may reach', () => {
  it('is as it always was when nobody chose', () => {
    expect(chosenNetwork(made(null))).toBeNull();
    expect(chosenNetwork(made(null, FORK))).toBeNull();
    expect(networkNow(made(null))).toEqual({ mode: 'open' });
    for (const more of [REAL, FORK, PULLED]) {
      expect(networkNow(made(null, more))).toEqual({ mode: 'closed' });
    }
    expect(networkNow(made(null, REAL), true)).toEqual({ mode: 'open' });
  });

  it('is still closed once what closed it is gone', () => {
    const left = { origin: { keptClosed: true } };
    expect(networkNow(made(null, left))).toEqual({ mode: 'closed' });
    expect(networkNow(made(null, { ...REAL, ...left }), true)).toEqual({
      mode: 'closed',
    });
    expect(networkNow(made({ network: { mode: 'open' } }, left))).toEqual({
      mode: 'open',
    });
  });

  it('is what was chosen, and nothing with data or code of others in it', () => {
    const open = { network: { mode: 'open' as const } };
    expect(networkNow(made(open, PULLED))).toEqual({ mode: 'open' });
    for (const more of [REAL, FORK]) {
      expect(networkNow(made(open, more))).toEqual({ mode: 'closed' });
    }
  });

  it('is said without a word that promises more', () => {
    expect(networkMeans({ mode: 'open' })).toBe(
      'This instance can reach the internet, including production services that have a public address.',
    );
    for (const mode of ['listed', 'closed'] as const) {
      const said = networkMeans({ mode });
      expect(said).toContain('what its stack shares');
      expect(said).not.toMatch(/isolated/i);
      expect(networkMeans({ mode }, { withOriginal: true })).not.toContain(
        'shares',
      );
    }
  });

  it('is the same list in whichever order it is written', () => {
    const list = (...of: Array<[string, number[]]>) => ({
      mode: 'listed' as const,
      addresses: of.map(([address, ports]) => ({
        address,
        ports: ports.map((port) => ({ port, protocol: 'TCP' as const })),
      })),
    });
    const one = list(['198.51.100.7/32', [443, 5432]], ['192.0.2.0/24', [80]]);
    expect(
      sameNetwork(
        one,
        list(['192.0.2.0/24', [80]], ['198.51.100.7', [5432, 443]]),
      ),
    ).toBe(true);
    expect(sameNetwork(one, list(['198.51.100.7', [443, 5432]]))).toBe(false);
    expect(sameNetwork({ mode: 'open' }, { mode: 'closed' })).toBe(false);
  });
});

describe('who may open an address', () => {
  it('is anybody only where that was asked for, and never with what is not its own', () => {
    expect(opensToAnybody(made({ signIn: false }))).toBe(true);
    expect(opensToAnybody(made({ signIn: false }, REAL))).toBe(false);
    expect(opensToAnybody(made({ signIn: false }, FORK))).toBe(false);
    for (const settings of [
      null,
      {},
      { signIn: true },
      { signIn: null },
      { signIn: 0 },
      { signIn: 'false' },
      { network: { mode: 'open' } },
    ]) {
      expect(opensToAnybody(made(settings as never))).toBe(false);
    }
    expect(opensToAnybody(null)).toBe(false);
    expect(opensToAnybody(undefined)).toBe(false);
  });

  it('is asked of a person whatever way it is written in a body', () => {
    for (const signIn of [false, 0, 'false', 'no', '']) {
      expect(asksToOpen({ signIn })).toBe(true);
    }
    for (const body of [
      null,
      undefined,
      {},
      { signIn: true },
      { signIn: null },
    ]) {
      expect(asksToOpen(body)).toBe(false);
    }
  });
});

it('says why neither can be chosen', () => {
  const nothing = { realData: false, fork: false, carriesKeys: false };
  expect(keptIn(nothing)).toBeNull();
  expect(keptIn({ ...nothing, realData: true })).toContain('data');
  expect(keptIn({ ...nothing, fork: true })).toContain('another repository');
  expect(keptIn({ ...nothing, carriesKeys: true })).toContain('key');
  const all = { realData: true, fork: true, carriesKeys: true };
  expect([
    closedBecause(nothing),
    closedBecause(all),
    closedBecause({ ...all, realData: false }),
    closedBecause({ ...nothing, carriesKeys: true }),
  ]).toEqual([null, 'data', 'fork', 'key']);
});
