import {
  Asked,
  ChangeState,
  changeProgress,
  foundEverywhere,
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

const said = (
  answers: Record<string, boolean>,
  today: string[] = [],
  ...misses: [string, string][]
): Asked => ({
  answers,
  today,
  steady: today,
  misses: misses.map(([address, name]) => ({ address, name })),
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
        'w-1': said({ '1.1.1.1': true, '9.9.9.10': true }),
        'm-1': said({ '1.1.1.1': true, '9.9.9.10': false }),
      }),
    ).toBe('9.9.9.10 does not answer from m-1. Nothing was changed.');
  });

  it('goes ahead when one that was there already is the broken one', () => {
    expect(
      refusedBy(state(), {
        'w-1': said({ '1.1.1.1': false, '9.9.9.10': true }),
      }),
    ).toBeNull();
  });

  it('is refused when what is left would answer nobody', () => {
    expect(
      refusedBy(state({ wanted: choice('8.8.8.8') }), {
        'w-1': said({ '8.8.8.8': false }),
      }),
    ).toContain('None of the name servers would answer from w-1');
  });

  it("asks for the provider's own before going back to them", () => {
    expect(
      refusedBy(state({ wanted: { source: 'provider' } }), {
        'w-1': said({ provider: false }),
      }),
    ).toContain("The provider's own name server does not answer from w-1");
  });

  it('is refused when a new one does not find a name found today', () => {
    const answers = { '1.1.1.1': true, '9.9.9.10': true };
    expect(
      refusedBy(state(), {
        'w-1': said(answers, ['app.example.com']),
        'm-1': said(
          answers,
          ['app.example.com'],
          ['9.9.9.10', 'app.example.com'],
        ),
      }),
    ).toBe(
      '9.9.9.10 does not find app.example.com from m-1, which finds it today. Nothing was changed.',
    );
  });

  it('is refused when the only one that finds a name is taken away', () => {
    expect(
      refusedBy(
        state({
          before: choice('10.0.0.53', '8.8.8.8'),
          wanted: choice('8.8.8.8'),
        }),
        {
          'w-1': said({ '8.8.8.8': true }, ['app.lan'], ['8.8.8.8', 'app.lan']),
        },
      ),
    ).toContain('None of the name servers would find app.lan from w-1');
  });

  it('goes ahead when one that was there already does not find a name and a new one does', () => {
    expect(
      refusedBy(state(), {
        'w-1': said(
          { '1.1.1.1': true, '9.9.9.10': true },
          ['app.example.com'],
          ['1.1.1.1', 'app.example.com'],
        ),
      }),
    ).toBeNull();
  });

  it('goes ahead when a new one misses a name that not all find today either', () => {
    expect(
      refusedBy(
        state({
          before: choice('10.0.0.53', '1.1.1.1'),
          wanted: choice('10.0.0.53', '9.9.9.10'),
        }),
        {
          'w-1': {
            ...said(
              { '10.0.0.53': true, '9.9.9.10': true },
              ['app.lan'],
              ['9.9.9.10', 'app.lan'],
            ),
            steady: [],
          },
        },
      ),
    ).toBeNull();
  });

  it('says that the ones put back by hand stay', () => {
    expect(wentBack(state({ why: 'X', rescued: true }))).toContain(
      'put back then stay',
    );
  });

  it('asks afterwards only for the names every server found before', () => {
    expect(
      foundEverywhere({
        'w-1': said({}, ['a.example', 'b.example']),
        'm-1': said({}, ['b.example']),
      }),
    ).toEqual(['b.example']);
    expect(foundEverywhere({})).toEqual([]);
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
