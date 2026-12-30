jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('ora', () => ({
  __esModule: true,
  default: () => ({ start: jest.fn(), stop: jest.fn(), text: '' }),
}));
const slept = jest.fn();
jest.mock('node:timers/promises', () => ({
  setTimeout: async (ms: number) => slept(ms),
}));
jest.mock('../../../lib/config-storage', () => ({
  ConfigStorage: jest.fn().mockImplementation(() => ({
    getApiUrlOrThrow: () => 'https://api.example.test/api/v1',
    getApiKeyOrThrow: () => 'key',
  })),
}));
jest.mock('../../../lib/context-banner', () => ({
  printContextBanner: jest.fn(),
}));
jest.mock('../../../lib/prompts', () => ({
  confirmPrompt: jest.fn(),
  confirmByTypingPrompt: jest.fn(),
  promptMaskedInput: jest.fn(),
}));
jest.mock('../../../lib/resolve-cluster', () => ({
  resolveClusterRef: async () => ({ id: 'c2', name: 'eu-2' }),
}));
const api = {
  get: jest.fn(),
  post: jest.fn(),
  put: jest.fn(),
  patch: jest.fn(),
  delete: jest.fn(),
};
jest.mock('../../../lib/api-client', () => ({
  ApiClient: jest.fn().mockImplementation(() => api),
}));

import {
  confirmByTypingPrompt,
  confirmPrompt,
  promptMaskedInput,
} from '../../../lib/prompts';
import CloneAbandon from './abandon';
import Clone from './index';
import CloneRetry from './retry';
import CloneStatus from './status';

const SHOP = {
  id: 's1',
  name: 'Shop',
  slug: 'shop',
  saved: true,
  projectId: 'p1',
  clusterId: 'c1',
  components: [],
  partial: false,
  sharedDependencies: [],
  notices: [],
};
const COPY = { ...SHOP, id: 's2', name: 'Shop staging', slug: 'shop-staging' };
const copy = {
  stackId: 's2',
  projectId: 'p1',
  clusterId: 'c1',
  name: 'Shop staging',
  state: null,
  copyOf: 'Shop',
  operationId: 'o1',
  progress: 100,
  waitingFor: [],
  trouble: null,
  error: null,
  components: [{ applicationId: 'a2', name: 'api', status: 'running' }],
};
const plan = {
  possible: true,
  projectId: 'p1',
  clusterId: 'c1',
  creates: [],
  shares: [],
  generated: [],
  needed: [],
  toConfirm: [],
  copiedAsIs: [],
  afterAddress: [],
  refused: [],
  taken: [],
  blocked: [],
  notes: [],
  closedNetwork: false,
  reachesOriginal: true,
  need: { cpuMillicores: 500, memoryMi: 1024, storageMi: 2048 },
  room: 'new_server',
};

let states: (object | null)[];
let last: object;

async function run(Cmd: any, argv: string[]) {
  const lines: string[] = [];
  const command = new Cmd(argv, {
    bin: 'flui',
    runHook: async () => ({ successes: [], failures: [] }),
  } as any);
  jest.spyOn(command, 'log').mockImplementation((line?: unknown) => {
    lines.push(String(line ?? ''));
  });
  let failure: string | undefined;
  let exit = 0;
  try {
    await command.run();
  } catch (error) {
    failure = (error as Error).message;
    exit = (error as any).oclif?.exit ?? 1;
  }
  return { out: lines.join('\n'), failure, exit };
}

const sent = () =>
  (['post', 'delete'] as const).flatMap((verb) =>
    api[verb].mock.calls.map(([path, body]) => [verb, path, body]),
  );
const notFound = () =>
  Object.assign(new Error('Stack not found'), { statusCode: 404 });

const FROM = '/projects/p1/stacks/s1/clone';
const AT = '/projects/p1/stacks/s2/cloning';

beforeEach(() => {
  jest.clearAllMocks();
  for (const mock of [
    ...Object.values(api),
    confirmPrompt,
    confirmByTypingPrompt,
    promptMaskedInput,
  ]) {
    jest.mocked(mock).mockReset();
  }
  states = [];
  last = copy;
  api.get.mockImplementation(async (path: string) => {
    if (path === '/projects') {
      return [
        { id: 'p1', name: 'Web team', slug: 'web-team' },
        { id: 'p2', name: 'Staging', slug: 'staging' },
      ];
    }
    if (path.endsWith('/stacks')) return [SHOP, COPY];
    if (path.endsWith('/cloning')) {
      const next = states.length ? states.shift() : last;
      if (next === null) throw notFound();
      return { ...copy, ...next };
    }
    throw new Error(`unexpected GET ${path}`);
  });
  api.post.mockImplementation(async (path: string, body: any) =>
    path.endsWith('/plan')
      ? plan
      : { ...copy, state: 'making', projectId: body.projectId ?? 'p1' },
  );
  api.delete.mockResolvedValue({ ...copy, state: 'leaving' });
});

const IN = ['--project', 'web-team'];

describe('flui stack clone', () => {
  it('shows the copy, makes it once its name is typed, and follows it to the end', async () => {
    jest.mocked(confirmByTypingPrompt).mockResolvedValue(true);
    states = [{ state: 'making', progress: 40 }, { state: 'making' }];
    const { out, exit } = await run(Clone, [
      ...['shop', 'Shop staging', ...IN, '--to-project', 'staging'],
      ...['--cluster', 'eu-2', '--component', 'api=tag:v2'],
    ]);
    expect(out).toContain('called Shop staging, in staging, on eu-2');
    expect(out).toContain('each can reach the other');
    expect(out).toContain('may be added and paid for');
    expect(jest.mocked(confirmByTypingPrompt).mock.calls[0][1]).toBe(
      'Shop staging',
    );
    const asked = {
      name: 'Shop staging',
      projectId: 'p2',
      clusterId: 'c2',
      versions: [{ component: 'api', from: 'tag', ref: 'v2' }],
      answers: [],
    };
    expect(sent()).toMatchObject([
      ['post', `${FROM}/plan`, asked],
      ['post', FROM, asked],
    ]);
    expect(api.get).toHaveBeenLastCalledWith('/projects/p2/stacks/s2/cloning');
    expect(slept).toHaveBeenCalledTimes(2);
    expect(out).toContain('Shop staging  done  a copy of Shop');
    expect(exit).toBe(0);
  });

  it('makes nothing when the name is not typed, or with --plan', async () => {
    jest.mocked(confirmByTypingPrompt).mockResolvedValue(false);
    const { out } = await run(Clone, ['shop', 'Two', ...IN]);
    expect(out).toContain('Nothing was made');
    const planned = await run(Clone, [
      ...['shop', 'Two', ...IN, '--plan', '-o', 'json'],
    ]);
    expect(JSON.parse(planned.out)).toEqual(plan);
    expect(sent().map(([, path]) => path)).toEqual([
      `${FROM}/plan`,
      `${FROM}/plan`,
    ]);
  });

  it('answers at once with --no-wait, and says how to follow it', async () => {
    last = { state: 'making' };
    const { out, exit } = await run(Clone, [
      ...['shop', 'Two', ...IN, '--yes', '--no-wait'],
    ]);
    expect(out).toContain('flui stack clone status s2 --project web-team');
    expect(slept).not.toHaveBeenCalled();
    expect(exit).toBe(0);
  });

  it('fails when the copy stops, and says how to go on or give it up', async () => {
    last = { state: 'failed', error: 'The image is not there.' };
    const { out, exit } = await run(Clone, ['shop', 'Two', ...IN, '--yes']);
    expect(out).toContain('The image is not there.');
    expect(out).toContain('flui stack clone retry s2 --project web-team');
    expect(out).toContain('flui stack clone abandon s2 --project web-team');
    expect(exit).toBe(1);
  });
});

const USES = ['copy', 'empty'];
const realData = {
  choices: [
    { component: 'postgres', engine: 'postgres', use: 'copy', uses: USES },
    { component: 'cache', engine: 'redis', use: 'empty', uses: USES },
  ],
  databases: [
    {
      name: 'postgres',
      engine: 'PostgreSQL',
      database: 'shop',
      version: '17',
      tables: 12,
      bytes: 1024,
      neededBytes: 4096,
      roomBytes: 1024 ** 3,
      anonymizedBy: [],
    },
  ],
  startsEmpty: [],
  dataKeys: [],
  notAnonymized: ['postgres'],
  refused: [],
  notes: ['Nothing keeps the copy apart.'],
  confirm: 'Shop',
};
type Asked = {
  projectId?: string;
  databases?: Array<{ component: string; use: string }>;
};
const planned = ({ databases = [] }: Asked) => ({
  ...realData,
  choices: realData.choices.map((c) => ({
    ...c,
    ...databases.find((d) => d.component === c.component),
  })),
});
const answered = (path: string, body: Asked = {}) => {
  if (path.endsWith('/retry-from-production/plan')) return planned(body);
  if (path.endsWith('/plan')) return { ...plan, realData: planned(body) };
  return { ...copy, state: 'making', projectId: body.projectId ?? 'p1' };
};

const made = () => sent().filter(([, path]) => !String(path).endsWith('/plan'));

describe('flui stack clone --with-data', () => {
  beforeEach(() => {
    api.post.mockImplementation(async (path: string, body: object) =>
      answered(path, body),
    );
  });

  it('shows what is copied, and asks for the name of the original and that of the copy', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(true);
    jest.mocked(confirmByTypingPrompt).mockResolvedValue(true);
    const { out, exit } = await run(Clone, [
      ...['shop', 'Two', ...IN, '--with-data'],
      ...['--data-key', 'api.SALT_KEY=reencrypt'],
    ]);
    expect(out).toContain('with its real data');
    expect(out).toContain('no step is declared as anonymizing it');
    expect(out).toContain('Nothing keeps the copy apart.');
    expect(
      jest.mocked(confirmByTypingPrompt).mock.calls.map(([, name]) => name),
    ).toEqual(['Shop', 'Two']);
    const dataKeys = [{ component: 'api', name: 'SALT_KEY', use: 'reencrypt' }];
    expect(sent()).toMatchObject([
      ['post', `${FROM}/from-production/plan`, { name: 'Two', dataKeys }],
      [
        'post',
        `${FROM}/from-production`,
        { name: 'Two', dataKeys, confirm: 'Shop', withoutAnonymization: true },
      ],
    ]);
    expect(exit).toBe(0);
  });

  it('says what starts empty and how to take it along, and sends what is chosen', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(true);
    jest.mocked(confirmByTypingPrompt).mockResolvedValue(true);
    const chosen = ['--with-data', '--data', 'postgres=empty'];
    const databases = [{ component: 'postgres', use: 'empty' }];
    const whole = [...databases, { component: 'cache', use: 'empty' }];
    const { out } = await run(Clone, ['shop', 'Two', ...IN, ...chosen]);
    expect(out).toMatch(
      /starts empty[\s\S]*cache {2}redis {2}--data cache=copy/,
    );
    await run(CloneRetry, ['s2', ...IN, ...chosen]);
    expect(sent()).toMatchObject([
      ['post', `${FROM}/from-production/plan`, { databases }],
      [
        'post',
        `${FROM}/from-production`,
        { databases: whole, confirm: 'Shop' },
      ],
      ['post', `${AT}/retry-from-production/plan`, { databases }],
      [
        'post',
        `${AT}/retry-from-production`,
        { databases: whole, confirm: 'Shop' },
      ],
    ]);
  });

  it('says of a flag left out what then holds, which is not the same when it goes on', () => {
    const told = ({ flags }: typeof Clone | typeof CloneRetry) =>
      [flags.data, flags['data-key']].map((f) => f.description);
    expect(told(Clone)).toEqual([
      expect.stringContaining('everything is copied but Redis and Valkey'),
      expect.stringContaining('Left out, it is new'),
    ]);
    for (const description of told(CloneRetry)) {
      expect(description).toMatch(/chosen when the copy was asked for$/);
    }
  });

  it('sends back all that the plan had, so that nothing else is copied', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(true);
    jest.mocked(confirmByTypingPrompt).mockResolvedValue(true);
    const whole = [
      { component: 'postgres', use: 'copy' },
      { component: 'cache', use: 'empty' },
    ];
    await run(Clone, ['shop', 'Two', ...IN, '--with-data']);
    await run(CloneRetry, ['s2', ...IN, '--with-data']);
    expect(made().map(([, , body]) => body)).toMatchObject([
      { databases: whole },
      { databases: whole },
    ]);
  });

  it('looks up the rest of a choice when nobody is shown it, and leaves none to Flui', async () => {
    const flags = [
      ...[...IN, '--with-data', '--confirm', 'Shop', '--not-anonymized'],
      ...['--yes', '-o', 'json'],
    ];
    for (const more of [[], ['--data', 'postgres=empty']]) {
      await run(Clone, ['shop', 'Two', ...flags, ...more]);
      await run(CloneRetry, ['s2', ...flags, ...more]);
    }
    const whole = [
      { component: 'postgres', use: 'empty' },
      { component: 'cache', use: 'empty' },
    ];
    const shown = [{ component: 'postgres', use: 'copy' }, whole[1]];
    expect(made().map(([, , body]) => (body as Asked).databases)).toEqual([
      shown,
      shown,
      whole,
      whole,
    ]);
  });

  it('names the backup the plan showed, whatever is taken before it is asked for', async () => {
    const [database, cache] = realData.choices;
    const seen = { from: 'backup', artifactId: 'b1' };
    const away = { ...realData, choices: [{ ...database, ...seen }, cache] };
    api.post.mockImplementation(async (path: string, body: Asked) => {
      if (path.endsWith('/retry-from-production/plan')) return away;
      if (path.endsWith('/plan')) return { ...plan, realData: away };
      return answered(path, body);
    });
    const flags = [
      ...[...IN, '--with-data', '--confirm', 'Shop', '--not-anonymized'],
      '--yes',
    ];
    for (const how of [[], ['-o', 'json']]) {
      await run(Clone, ['shop', 'Two', ...flags, ...how]);
      await run(CloneRetry, ['s2', ...flags, ...how]);
    }
    const said = [
      { component: 'postgres', use: 'copy', ...seen },
      { component: 'cache', use: 'empty' },
    ];
    expect(made().map(([, , body]) => (body as Asked).databases)).toEqual(
      Array(4).fill(said),
    );
  });

  it.each([
    ['the data may not be used as it is', false, [true, true]],
    ['the name of the original is not typed', true, [false, true]],
    ['the name of the copy is not typed', true, [true, false]],
  ])('makes nothing when %s', async (_what, asItIs, typed) => {
    jest.mocked(confirmPrompt).mockResolvedValue(asItIs);
    for (const yes of typed) {
      jest.mocked(confirmByTypingPrompt).mockResolvedValueOnce(yes);
    }
    const { out } = await run(Clone, ['shop', 'Two', ...IN, '--with-data']);
    expect(out).toContain('Nothing was made');
    expect(sent()).toHaveLength(1);
  });

  it('asks nothing with --yes, and is refused without --confirm', async () => {
    const argv = ['shop', 'Two', ...IN, '--with-data', '--yes', '-o', 'json'];
    const no = await run(Clone, argv);
    expect(no.failure).toContain('add --confirm');
    expect(sent()).toEqual([]);
    await run(Clone, [...argv, '--confirm', 'Shop', '--not-anonymized']);
    expect(made()).toMatchObject([
      [
        'post',
        `${FROM}/from-production`,
        { confirm: 'Shop', withoutAnonymization: true },
      ],
    ]);
    expect(confirmPrompt).not.toHaveBeenCalled();
  });

  it('says that the data has to be copied again, and has it copied', async () => {
    last = {
      state: 'failed',
      error: 'The data of the original was removed.',
      copiesDataAgain: true,
      realData: {
        askedAt: '2026-12-27T10:00:00Z',
        copiedAt: null,
        state: 'cleared',
        saved: false,
        databases: [],
        notAnonymized: false,
      },
      steps: [
        {
          component: 'postgres',
          what: 'copy',
          name: 'copy',
          state: 'failed',
          reason: 'It did not end.',
          log: null,
          optional: false,
        },
      ],
    };
    const { out } = await run(CloneStatus, ['s2', ...IN]);
    expect(out).toContain('clone retry s2 --project web-team --with-data');
    expect(out).toContain('copying the data of the original');
    expect(out).toContain('its network is the one of its project');
    expect(out).not.toContain('neither the internet');

    jest.mocked(confirmPrompt).mockResolvedValue(true);
    jest.mocked(confirmByTypingPrompt).mockResolvedValueOnce(false);
    const no = await run(CloneRetry, ['s2', ...IN, '--with-data']);
    expect(no.out).toContain('Nothing changed');
    last = copy;
    jest.mocked(confirmByTypingPrompt).mockResolvedValueOnce(true);
    await run(CloneRetry, ['s2', ...IN, '--with-data']);
    expect(sent()).toMatchObject([
      ['post', `${AT}/retry-from-production/plan`, {}],
      ['post', `${AT}/retry-from-production/plan`, {}],
      [
        'post',
        `${AT}/retry-from-production`,
        { confirm: 'Shop', withoutAnonymization: true },
      ],
    ]);
  });
});

describe('a permanent copy that stopped', () => {
  it('is shown, and goes on from where it was', async () => {
    states = [{ state: 'needs_check' }];
    const { out } = await run(CloneStatus, ['shop staging', ...IN]);
    expect(out).toContain('its data needs a check');
    expect(out).toContain('--data-checked');
    await run(CloneRetry, ['s2', ...IN, '--data-checked']);
    expect(sent()).toEqual([['post', `${AT}/retry`, { dataChecked: true }]]);
  });

  it('is given up only once its name is typed, and followed until it is not there', async () => {
    states = [{ state: 'failed' }];
    jest.mocked(confirmByTypingPrompt).mockResolvedValueOnce(false);
    const no = await run(CloneAbandon, ['Shop staging', ...IN]);
    expect(no.out).toContain('Nothing changed');
    expect(sent()).toEqual([]);

    states = [{ state: 'failed' }, { state: 'leaving' }, null];
    jest.mocked(confirmByTypingPrompt).mockResolvedValueOnce(true);
    const yes = await run(CloneAbandon, ['Shop staging', ...IN]);
    expect(sent()).toEqual([['delete', AT, undefined]]);
    expect(yes.out).toContain('Shop staging is gone');
    expect(yes.exit).toBe(0);
  });

  it('is not what a finished stack is', async () => {
    const { failure } = await run(CloneAbandon, ['shop staging', ...IN]);
    expect(failure).toContain('nothing to give up');
    expect(sent()).toEqual([]);
  });
});
