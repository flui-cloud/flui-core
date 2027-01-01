import {
  ChangeState,
  changeProgress,
  nextServer,
  refusedBy,
  toPutBack,
  wentBack,
  withNewcomers,
  withProgress,
} from './name-servers-change.core';

const choice = (...servers: string[]) => ({
  source: 'addresses' as const,
  servers,
});

const state = (over: Partial<ChangeState> = {}): ChangeState => ({
  changeId: 'c1',
  phase: 'servers',
  before: choice('1.1.1.1', '8.8.8.8'),
  wanted: choice('1.1.1.1', '9.9.9.10'),
  servers: [
    { name: 'w-1', progress: 'waiting' },
    { name: 'm-1', progress: 'waiting' },
  ],
  notes: [],
  ...over,
});

describe('a change of name servers', () => {
  it('is refused when a new one does not answer one of the servers', () => {
    expect(
      refusedBy(state(), {
        'w-1': { '1.1.1.1': true, '9.9.9.10': true },
        'm-1': { '1.1.1.1': true, '9.9.9.10': false },
      }),
    ).toBe('9.9.9.10 does not answer from m-1. Nothing was changed.');
  });

  it('goes ahead when one that was there already is the broken one', () => {
    expect(
      refusedBy(state(), {
        'w-1': { '1.1.1.1': false, '9.9.9.10': true },
      }),
    ).toBeNull();
  });

  it('is refused when what is left would answer nobody', () => {
    expect(
      refusedBy(state({ wanted: choice('8.8.8.8') }), {
        'w-1': { '8.8.8.8': false },
      }),
    ).toContain('None of the name servers would answer from w-1');
  });

  it("asks for the provider's own before going back to them", () => {
    expect(
      refusedBy(state({ wanted: { source: 'provider' } }), {
        'w-1': { provider: false },
      }),
    ).toContain("The provider's own name server does not answer from w-1");
  });

  it('changes one server after the other and undoes in the other direction', () => {
    let now = state();
    expect(nextServer(now)).toBe('w-1');
    now = withProgress(now, 'w-1', 'changed');
    expect(nextServer(now)).toBe('m-1');
    now = withProgress(now, 'm-1', 'changed');
    expect(nextServer(now)).toBeNull();
    expect(toPutBack(now)).toEqual(['m-1', 'w-1']);
    expect(toPutBack(withProgress(now, 'm-1', 'back'))).toEqual(['w-1']);
  });

  it('takes in a server that joined meanwhile', () => {
    const now = withNewcomers(state(), ['w-1', 'm-1', 'w-2']);
    expect(now.servers.at(-1)).toEqual({ name: 'w-2', progress: 'waiting' });
    expect(withNewcomers(now, ['w-1', 'm-1', 'w-2'])).toEqual(now);
  });

  it('moves forward', () => {
    const half = withProgress(state(), 'w-1', 'changed');
    expect(changeProgress(state({ phase: 'trying' }))).toBeLessThan(
      changeProgress(half),
    );
    expect(changeProgress(half)).toBeLessThan(
      changeProgress(state({ phase: 'applications' })),
    );
    expect(changeProgress(state({ phase: 'done' }))).toBe(100);
  });

  it('names the servers that could not be put back', () => {
    const stuck = withProgress(
      state({ why: 'On w-1, names stopped resolving' }),
      'm-1',
      'not_back',
    );
    expect(wentBack(stuck)).toContain('except on m-1');
    expect(wentBack(state({ why: 'X' }))).toBe(
      'X. The earlier name servers (1.1.1.1 (Cloudflare), 8.8.8.8 (Google)) are back everywhere.',
    );
  });
});
