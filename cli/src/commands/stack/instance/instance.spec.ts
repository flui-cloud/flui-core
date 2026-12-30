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
import Abandon from './abandon';
import Create from './create';
import Defaults from './defaults';
import Delete from './delete';
import Extend from './extend';
import Limits from './limits';
import List from './list';
import Promote from './promote';
import RecreateData from './recreate-data';
import RestoreData from './restore-data';
import Retry from './retry';
import Show from './show';
import Sleep from './sleep';
import Update from './update';
import Access from './access';
import Wake from './wake';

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
const END = '2027-01-04T00:00:00.000Z';
const instance = {
  id: 'i1',
  name: 'shop-k3x9q2',
  code: 'k3x9q2',
  stackId: 's1',
  projectId: 'p1',
  clusterId: 'c1',
  state: 'ready',
  waitingForRoom: false,
  lastError: null,
  addresses: null,
  origin: { via: 'cli', pullRequest: null },
  originKey: 'checkout-42',
  versions: [
    { component: 'api', from: 'commit', ref: '4f1c2e9', digest: null },
  ],
  createdAt: '2027-01-01T00:00:00.000Z',
  expiresAt: END,
  latestExpiry: '2027-01-15T00:00:00.000Z',
  removedAt: null,
  remains: [],
  attempt: null,
  components: [{ applicationId: 'a1', name: 'api', status: 'running' }],
  data: {
    steps: [] as object[],
    savedAt: null as string | null,
    saveMinutes: null as number | null,
    restoreMinutes: null as number | null,
    notes: [],
  },
  realData: null as object | null,
};
const plan = {
  possible: true,
  creates: [
    {
      name: 'api',
      title: 'Application',
      from: 'branch',
      version: 'checkout',
      volumes: ['uploads'],
      scheduledJobs: ['nightly'],
      addresses: ['api-k3x9q2.example.com'],
    },
  ],
  shares: [{ name: 'mail', uses: 'mailpit' }],
  generated: [{ component: 'db', variable: 'POSTGRES_PASSWORD' }],
  needed: [],
  toConfirm: [],
  copiedAsIs: [],
  afterAddress: [],
  refused: [],
  taken: [],
  blocked: [],
  notes: [],
  closedNetwork: false,
  need: { cpuMillicores: 500, memoryMi: 1024, storageMi: 2048 },
  room: 'now',
  expiresAt: END,
  limits: { perStack: 3, perProject: 5, perInstallation: 10 },
  counted: { stack: 1, project: 1, installation: 2 },
  existingInstanceId: null,
};
const USES = ['copy', 'empty'];
const REAL_PLAN = {
  choices: [
    { component: 'db', engine: 'postgres', use: 'copy', uses: USES },
    { component: 'cache', engine: 'redis', use: 'empty', uses: USES },
  ],
  databases: [
    {
      name: 'db',
      engine: 'postgres',
      database: 'shop',
      version: '17',
      tables: 12,
      bytes: 300 * 1024 ** 2,
      neededBytes: 1024 ** 3,
      roomBytes: 5 * 1024 ** 3,
      anonymizedBy: [] as string[],
    },
  ],
  startsEmpty: [],
  dataKeys: [{ component: 'api', name: 'SALT_KEY', known: false, use: 'new' }],
  notAnonymized: ['db'],
  refused: [] as object[],
  notes: ['Nothing is written in the original.'],
  confirm: 'Shop',
};
/** The choice of the plan, with what was asked otherwise. */
const TAKEN = '2026-12-20T10:00:00.000Z';
const BEFORE = '2026-12-19T10:00:00.250Z';
/** What the next plans say otherwise. */
let real: {
  bytes?: number;
  uncheckedBackups?: string[];
  stop?: object;
} = {};
const realPlan = ({
  databases = [],
}: {
  databases?: Array<{ component: string; use: string; at?: string }>;
} = {}) => {
  const at = databases.find((d) => d.at)?.at;
  const { uncheckedBackups, stop, ...size } = real;
  const dataAt = at && new Date(at).toISOString();
  return {
    ...REAL_PLAN,
    ...(uncheckedBackups ? { uncheckedBackups } : {}),
    ...(stop ? { stop } : {}),
    choices: REAL_PLAN.choices.map((c) => ({
      ...c,
      ...databases.find((d) => d.component === c.component),
      ...(at && c.component === 'db'
        ? {
            artifactId: 'b1',
            at: dataAt,
            moments: true,
            backups: [
              { artifactId: 'b1', takenAt: TAKEN, moments: true },
              { artifactId: 'b0', takenAt: BEFORE, moments: false },
            ],
          }
        : {}),
    })),
    databases: REAL_PLAN.databases.map((d) => ({
      ...d,
      ...size,
      ...(at ? { backup: { artifactId: 'b1', takenAt: TAKEN, dataAt } } : {}),
    })),
  };
};
const WHOLE = [
  { component: 'db', use: 'copy' },
  { component: 'cache', use: 'empty' },
];
const NEEDED = {
  component: 'api',
  variable: 'STRIPE_KEY',
  reason: 'It is a key of the original.',
};
const LIMITS = {
  perStack: 3,
  perProject: 5,
  perInstallation: 20,
  cpuMillicores: 4000,
  memoryMi: 8192,
  storageMi: 20480,
  maxHours: 336,
  diskMustHold: false,
};
const settings = {
  ...LIMITS,
  perInstallation: 10,
  defaultHours: 72,
  defaults: LIMITS,
  ranges: {
    perStack: { min: 0, max: 50 },
    perProject: { min: 0, max: 100 },
    perInstallation: { min: 0, max: 500 },
    cpuMillicores: { min: 100, max: 64000 },
    memoryMi: { min: 128, max: 262144 },
    storageMi: { min: 0, max: 1048576 },
    maxHours: { min: 1, max: 720 },
  },
};

const AT = '/projects/p1/stack-instances/i1';
const NEW = '/projects/p1/stacks/s1/instances';
let states: string[];
let seen: object;
let own: object | null;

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
  (['post', 'put', 'patch', 'delete'] as const).flatMap((verb) =>
    api[verb].mock.calls.map(([path, body]) => [verb, path, body]),
  );
const made = () => sent().filter(([, path]) => !String(path).endsWith('/plan'));
const tty = (value: boolean) =>
  Object.defineProperty(process.stdin, 'isTTY', {
    value,
    configurable: true,
    writable: true,
  });
const wasTTY = process.stdin.isTTY;
afterAll(() => tty(wasTTY));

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
  tty(false);
  states = [];
  real = {};
  seen = instance;
  own = null;
  api.get.mockImplementation(async (path: string) => {
    if (path === '/projects')
      return [{ id: 'p1', name: 'Web team', slug: 'web-team' }];
    if (path === '/projects/p1') return { id: 'p1', instanceLimits: own };
    if (path === '/projects/p1/stacks') return [SHOP];
    if (path.startsWith(NEW)) return [seen];
    if (path === '/stack-instance-settings') return settings;
    if (path === AT) {
      const state = states.shift();
      return state ? { ...seen, state } : seen;
    }
    if (path === `${AT}/removal-preview`) {
      return {
        applications: [{ id: 'a1', name: 'api' }],
        databases: [{ id: 'd1', name: 'db', engine: 'postgres' }],
        volumes: [
          { name: 'uploads', applicationName: 'api', sizeLabel: '12 MB' },
        ],
        totalLabel: '12 MB',
        volumesKnown: true,
        dataWarning: null,
        notes: [],
      };
    }
    throw new Error(`unexpected GET ${path}`);
  });
  api.post.mockImplementation(async (path: string, body?: object) => {
    if (path === `${NEW}/plan`) return plan;
    if (path === `${NEW}/from-production/plan`) {
      return { ...plan, realData: realPlan(body) };
    }
    if (path.endsWith('/recreate-from-production/plan')) return realPlan(body);
    return { ...instance, state: 'requested', created: true };
  });
  api.patch.mockResolvedValue(instance);
  api.put.mockResolvedValue(settings);
  api.delete.mockResolvedValue({ ...instance, state: 'removing' });
});

const LISTED = {
  mode: 'listed',
  addresses: [
    { address: '198.51.100.7', ports: [{ port: 5432, protocol: 'TCP' }] },
    {
      address: '192.0.2.0/24',
      ports: [
        { port: 443, protocol: 'TCP' },
        { port: 53, protocol: 'UDP' },
      ],
    },
  ],
};
const ALLOW = [
  ...['--allow', '198.51.100.7:5432'],
  ...['--allow', '192.0.2.0/24:443,53/udp'],
];

describe('what an instance reaches, and who may open it', () => {
  it('is sent as it was said, and left to the stack when it was not', async () => {
    await run(Create, ['shop', '--yes', '--no-sign-in', ...ALLOW]);
    for (const [, , body] of sent()) {
      expect(body).toMatchObject({ network: LISTED, signIn: false });
    }
    api.post.mockClear();
    await run(Create, ['shop', '--yes']);
    expect(JSON.parse(JSON.stringify(sent()[1][2]))).not.toHaveProperty(
      'network',
    );
  });

  it.each([
    [['--network', 'listed'], 'needs at least one --allow'],
    [['--network', 'closed', '--allow', '198.51.100.7:1'], 'not closed'],
    [['--allow', '198.51.100.7'], 'takes an address and its ports'],
  ])('is not guessed: %s', async (argv, says) => {
    const { failure } = await run(Create, ['shop', '--yes', ...argv]);
    expect(failure).toContain(says);
    expect(sent()).toEqual([]);
  });

  it('is shown with what it means', async () => {
    seen = {
      ...instance,
      network: { ...LISTED, means: 'It reaches only the addresses listed.' },
      signIn: false,
      usedByAnybody: ['"mail" of the original'],
    };
    const { out } = await run(Show, ['shop-k3x9q2']);
    expect(out).toContain('They use "mail" of the original through it.');
    expect(out).toContain('It reaches only the addresses listed.');
    expect(out).toContain('192.0.2.0/24 on 443, 53/udp');
    expect(out).toContain('Anybody who has one of its addresses can open it');
  });
});

describe('flui stack instance defaults', () => {
  let now: object | null | undefined;
  beforeEach(() => {
    now = null;
    const get = api.get.getMockImplementation();
    api.get.mockImplementation(async (path: string) =>
      path === '/projects/p1/stacks'
        ? [{ ...SHOP, instanceDefaults: now }]
        : get(path),
    );
    api.put.mockImplementation(async (_path: string, body: object) => ({
      ...SHOP,
      instanceDefaults: body,
    }));
  });
  const PUT = '/projects/p1/stacks/s1/instance-defaults';

  it('shows them, and changes only what is said', async () => {
    expect((await run(Defaults, ['shop'])).out).toContain('three days');
    expect(sent()).toEqual([]);
    now = { hours: 8, network: LISTED, signIn: true };
    const { out } = await run(Defaults, ['shop', '--for', '2d']);
    expect(sent()).toEqual([
      ['put', PUT, { hours: 48, network: LISTED, signIn: true }],
    ]);
    expect(out).toContain('Last 2d.');
    expect(out).toContain('only the addresses listed');
    api.put.mockClear();
    await run(Defaults, ['shop', '--reset', 'network', '--reset', 'sign-in']);
    expect(sent()).toEqual([['put', PUT, { hours: 8 }]]);
    const both = ['--reset', 'network', '--network', 'open'];
    expect((await run(Defaults, ['shop', ...both])).failure).toContain(
      'not both',
    );
  });

  it('asks before the next ones are open to anybody', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(false);
    const { out } = await run(Defaults, ['shop', '--no-sign-in']);
    expect(out).toContain('Nothing was changed');
    expect(sent()).toEqual([]);
    expect(
      (await run(Defaults, ['shop', '--no-sign-in', '-o', 'json'])).failure,
    ).toContain('--yes');
    await run(Defaults, ['shop', '--no-sign-in', '--yes']);
    expect(sent()).toEqual([['put', PUT, { signIn: false }]]);
  });

  it('says so when the installation is older', async () => {
    now = undefined;
    expect((await run(Defaults, ['shop'])).failure).toContain('Update it');
  });
});

describe('flui stack instance create', () => {
  it('shows what it would be, asks, and follows it until it is ready', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(true);
    states = ['requested', 'preparing'];
    const { out, exit, failure } = await run(Create, [
      'shop',
      ...['--component', 'api=branch:checkout', '--cluster', 'eu-2'],
      ...['--shared-address', 'mail=mail.example.com'],
    ]);
    expect(failure).toBeUndefined();
    expect(out).toContain('api  Application  branch checkout');
    expect(out).toContain('starts without data: uploads');
    expect(out).toContain('scheduled jobs switched off: nightly');
    expect(out).toContain('mail  mailpit');
    expect(out).toContain('db.POSTGRES_PASSWORD');
    expect(out).toContain('1 of 3 for this stack');
    expect(jest.mocked(confirmPrompt).mock.calls[0][1]).toBe(false);
    const asked = {
      versions: [{ component: 'api', from: 'branch', ref: 'checkout' }],
      clusterId: 'c2',
      dependencyChoices: [{ name: 'mail', address: 'mail.example.com' }],
      answers: [],
    };
    expect(sent()).toMatchObject([
      ['post', `${NEW}/plan`, asked],
      ['post', NEW, { ...asked, via: 'cli' }],
    ]);
    expect(slept).toHaveBeenCalledTimes(2);
    expect(out).toContain('shop-k3x9q2  ready');
    expect(out).toContain('not known yet');
    expect(exit).toBe(0);
  });

  it('shows the addresses once the API knows them', async () => {
    seen = {
      ...instance,
      addresses: [{ component: 'api', url: 'https://api-k3x9q2.example.com' }],
    };
    const { out } = await run(Create, ['shop', '--yes']);
    expect(out).toContain('api  https://api-k3x9q2.example.com');
  });

  it('asks unseen for what is missing, and plans again with the answers', async () => {
    tty(true);
    jest.mocked(confirmPrompt).mockResolvedValue(true);
    jest.mocked(promptMaskedInput).mockResolvedValue('sk-live-123');
    api.post.mockResolvedValueOnce({ ...plan, needed: [NEEDED] });
    const { out } = await run(Create, ['shop']);
    const answers = [
      {
        component: 'api',
        name: 'STRIPE_KEY',
        use: 'value',
        value: 'sk-live-123',
      },
    ];
    expect(sent().map(([, path]) => path)).toEqual([
      `${NEW}/plan`,
      `${NEW}/plan`,
      NEW,
    ]);
    expect(made()[0][2]).toMatchObject({ answers });
    expect(out).not.toContain('sk-live-123');
  });

  it('makes nothing when the answer is no, with --plan, or when it is refused', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(false);
    expect((await run(Create, ['shop'])).out).toContain('Nothing was made');
    expect((await run(Create, ['shop', '--plan'])).exit).toBe(0);
    api.post.mockResolvedValue({
      ...plan,
      possible: false,
      refused: [{ component: 'api', field: null, reason: 'It has no image.' }],
      blocked: [{ code: 'X', message: 'This stack has three already.' }],
    });
    const { out, exit } = await run(Create, ['shop', '--yes']);
    expect(out).toContain('api: It has no image.');
    expect(out).toContain('This stack has three already.');
    expect(exit).toBe(1);
    expect(made()).toEqual([]);
  });

  it('prints one JSON answer in CI, with the key, and asks nothing', async () => {
    tty(true);
    states = ['preparing'];
    const { out, exit } = await run(Create, [
      ...['shop', '--key', 'checkout-42', '--yes', '-o', 'json'],
    ]);
    expect(JSON.parse(out)).toMatchObject({
      id: 'i1',
      state: 'ready',
      created: true,
    });
    expect(sent()).toHaveLength(1);
    expect(sent()[0][2]).toMatchObject({ originKey: 'checkout-42' });
    expect(confirmPrompt).not.toHaveBeenCalled();
    expect(exit).toBe(0);
    expect((await run(Create, ['shop', '-o', 'json'])).failure).toContain(
      'add --plan or --yes',
    );
  });

  it('brings the instance of a key to new versions only with --update, and only when they are new', async () => {
    api.post.mockResolvedValue({ ...instance, created: false });
    const ci = (ref: string, ...more: string[]) =>
      run(Create, [
        ...['shop', '--key', 'checkout-42', '--yes', '-o', 'json'],
        ...['--component', `api=commit:${ref}`, ...more],
      ]);
    await ci('bbbbbbb');
    await ci('4f1c2e9', '--update');
    expect(api.patch).not.toHaveBeenCalled();
    await ci('bbbbbbb', '--update');
    expect(api.patch).toHaveBeenCalledWith(AT, {
      versions: [{ component: 'api', from: 'commit', ref: 'bbbbbbb' }],
    });
  });

  it('fails when it does not get ready, and says how to go on', async () => {
    seen = { ...instance, state: 'needs_check', lastError: 'Migration broke.' };
    const { out, exit } = await run(Create, ['shop', '--yes']);
    expect(out).toContain('Migration broke.');
    expect(out).toContain(
      'flui stack instance retry k3x9q2 --project web-team --data-checked',
    );
    expect(exit).toBe(1);
  });

  it('also names the last commit for the one of a pull request', async () => {
    seen = {
      ...instance,
      state: 'needs_check',
      stackId: 's1',
      origin: {
        via: 'pull_request',
        pullRequest: { repository: 'acme/shop', number: 7 },
      },
    };
    const { out } = await run(Create, ['shop', '--yes']);
    expect(out).toContain(
      'flui stack preview request s1 7 --repository acme/shop --project web-team --data-checked',
    );
    expect(out).toContain(
      'flui stack instance retry k3x9q2 --project web-team --data-checked',
    );
  });

  it('returns at once with --no-wait', async () => {
    seen = { ...instance, state: 'preparing' };
    const { out, exit } = await run(Create, ['shop', '--yes', '--no-wait']);
    expect(slept).not.toHaveBeenCalled();
    expect(out).toContain('flui stack instance show k3x9q2');
    expect(exit).toBe(0);
  });
});

describe('flui stack instance list and show', () => {
  it('lists state, end and key, and asks for the removed ones only with --all', async () => {
    const { out } = await run(List, []);
    expect(out).toMatch(/shop-k3x9q2\s+k3x9q2\s+ready/);
    expect(out).toContain('key checkout-42');
    await run(List, ['shop', '--all', '-o', 'json']);
    expect(api.get).toHaveBeenLastCalledWith(`${NEW}?includeRemoved=true`);
  });

  it.each(['k3x9q2', 'K3X9Q2', 'checkout-42', 'shop-k3x9q2'])(
    'finds one by %s',
    async (ref) => {
      const { out } = await run(Show, [ref]);
      expect(out).toContain('api  commit 4f1c2e9');
      expect(out).toContain('at the latest');
    },
  );

  it('goes by the earlier end once its pull request is closed', async () => {
    const goesAwayAt = '2027-01-01T06:00:00.000Z';
    seen = { ...instance, goesAwayAt } as never;
    const earlier = `goes away by itself ${new Date(goesAwayAt).toLocaleString()}`;
    const { out } = await run(Show, ['k3x9q2']);
    expect(out.toLowerCase()).toContain(earlier.toLowerCase());
    expect(out).toContain('because its pull request is closed');
    api.patch.mockResolvedValue(seen);
    const extended = await run(Extend, ['k3x9q2', '--for', '24h']);
    expect(extended.out).toContain(earlier);
    expect(extended.out).toContain('Reopen it to keep the instance');
    seen = { ...instance, goesAwayAt: instance.expiresAt } as never;
    expect((await run(Show, ['k3x9q2'])).out).not.toContain('pull request');
  });

  it('says where to look for one it does not find', async () => {
    expect((await run(Show, ['nope'])).failure).toContain(
      'flui stack instance list',
    );
  });
});

describe('flui stack instance extend, update and retry', () => {
  it('adds the time to the end it has', async () => {
    await run(Extend, ['k3x9q2', '--for', '24h']);
    expect(sent()).toEqual([
      ['patch', AT, { expiresAt: '2027-01-05T00:00:00.000Z' }],
    ]);
    expect((await run(Extend, ['k3x9q2'])).failure).toBeDefined();
  });

  it('shows the version it leaves and the one it takes, and asks', async () => {
    jest.mocked(confirmPrompt).mockResolvedValueOnce(false);
    const argv = ['k3x9q2', '--component', 'api=pr:42'];
    const { out } = await run(Update, argv);
    expect(out).toContain('api  commit 4f1c2e9 -> pull request 42');
    expect(sent()).toEqual([]);
    jest.mocked(confirmPrompt).mockResolvedValueOnce(true);
    states = ['preparing'];
    expect((await run(Update, argv)).exit).toBe(0);
    expect(sent()).toEqual([
      [
        'patch',
        AT,
        { versions: [{ component: 'api', from: 'pull_request', ref: '42' }] },
      ],
    ]);
  });

  it('says which new backup is loaded into it, and when it was taken, before it goes on', async () => {
    const db = {
      component: 'db',
      artifactId: 'b1',
      takenAt: '2026-12-20T10:00:00.000Z',
    };
    seen = { ...instance, state: 'failed', newBackups: [db] };
    const said = /db {2}the new backup taken 2026-12-20T10:00:00Z \(.* ago\)/;
    expect((await run(Show, ['k3x9q2'])).out).toMatch(said);

    jest.mocked(confirmPrompt).mockResolvedValueOnce(false);
    const argv = ['k3x9q2', '--component', 'api=pr:42'];
    const { out } = await run(Update, argv);
    expect(out).toMatch(said);
    expect(out).not.toContain('the data stay as they are');

    api.post.mockImplementationOnce(async () => {
      seen = { ...instance };
      return seen;
    });
    const again = (await run(Retry, ['k3x9q2'])).out;
    expect(again).toContain('This is loaded into it:');
    expect(again).toMatch(said);
    seen = { ...instance };
    expect((await run(Retry, ['k3x9q2'])).out).not.toContain('is loaded');
  });

  it('says the data was checked only when told so', async () => {
    await run(Retry, ['k3x9q2']);
    await run(Retry, ['k3x9q2', '--data-checked']);
    expect(sent()).toEqual([
      ['post', `${AT}/retry`, {}],
      ['post', `${AT}/retry`, { dataChecked: true }],
    ]);
  });
});

describe('the data of an instance', () => {
  const was = instance.data;
  afterEach(() => {
    instance.data = was;
  });

  it('is made again from nothing only once somebody agrees', async () => {
    jest.mocked(confirmPrompt).mockResolvedValueOnce(false);
    const { out } = await run(RecreateData, ['k3x9q2']);
    expect(out).toContain('databases and volumes of shop-k3x9q2 is lost');
    expect(sent()).toEqual([]);
    jest.mocked(confirmPrompt).mockResolvedValueOnce(true);
    expect((await run(RecreateData, ['k3x9q2'])).exit).toBe(0);
    expect(sent()).toEqual([['post', `${AT}/data/recreate`, undefined]]);
  });

  it('goes back only to what was saved', async () => {
    const none = await run(RestoreData, ['k3x9q2', '--yes']);
    expect(none.failure).toContain('Nothing is saved');
    expect(sent()).toEqual([]);
    instance.data = { ...was, savedAt: '2027-01-01T00:00:00.000Z' };
    expect((await run(RestoreData, ['k3x9q2', '--yes'])).exit).toBe(0);
    expect(sent()).toEqual([['post', `${AT}/data/restore`, undefined]]);
  });

  it('names what does not go back before it does, and for how long it stops', async () => {
    const saved = {
      ...was,
      savedAt: '2027-01-01T00:00:00.000Z',
      restoreMinutes: 3,
    };
    instance.data = {
      ...saved,
      notKept: ['What "cache" has is in memory only. It is not saved.'],
    } as typeof was;
    jest.mocked(confirmPrompt).mockResolvedValueOnce(false);
    const { out } = await run(RestoreData, ['k3x9q2']);
    expect(out).toContain('All the data of');
    expect(out).toContain('What "cache" has is in memory only');
    expect(out).toContain('stops meanwhile, for about 3 minutes');
    expect(sent()).toEqual([]);
  });

  it('is saved before an update that says so', async () => {
    await run(Update, [
      'k3x9q2',
      '--component',
      'api=pr:42',
      '--save-data',
      '--yes',
    ]);
    expect(sent()[0][2]).toMatchObject({ saveData: true });
  });

  it('says for how long a save stops it, or that nobody knows yet', async () => {
    const asked = async () => {
      jest.mocked(confirmPrompt).mockResolvedValueOnce(false);
      const flags = ['k3x9q2', '--component', 'api=pr:42', '--save-data'];
      return (await run(Update, flags)).out;
    };
    instance.data = { ...was };
    expect(await asked()).toContain('is measured before anything stops');
    instance.data = { ...was, saveMinutes: 1 };
    expect(await asked()).toContain('is saved, for about 1 minute as last');
    expect(sent()).toEqual([]);
  });

  it('shows why a step failed, with the end of what it printed', async () => {
    instance.data = {
      ...was,
      steps: [
        {
          component: 'api',
          name: 'migrate',
          what: 'step',
          state: 'failed',
          optional: false,
          reason: 'It ended with code 1.',
          log: 'altering table\nduplicate column\n',
        },
      ],
    };
    const { out } = await run(Show, ['k3x9q2']);
    expect(out).toContain('api  migrate  failed');
    expect(out).toContain('It ended with code 1.');
    expect(out).toContain('| duplicate column');
  });
});

describe('flui stack instance access', () => {
  const keys = [
    {
      component: 'web',
      url: 'https://web-1.example.com',
      cookie: '__Host-flui-gw-e1=v1.u1.9.mac',
      until: '2027-01-01T08:00:00.000Z',
      reason: null,
    },
    {
      component: 'admin',
      url: 'https://admin-1.example.com',
      cookie: null,
      until: null,
      reason: 'access to it requires at least the operator role',
    },
  ];

  it('gives what to send to each address, and says which cannot be opened', async () => {
    api.post.mockResolvedValue({ keys });
    const { out } = await run(Access, ['k3x9q2']);
    expect(sent()).toEqual([['post', `${AT}/address-keys`, undefined]]);
    expect(out).toContain(
      "curl -H 'Cookie: __Host-flui-gw-e1=v1.u1.9.mac' https://web-1.example.com",
    );
    expect(out).toContain('requires at least the operator role');
  });

  it('prints only JSON when asked to', async () => {
    api.post.mockResolvedValue({ keys });
    const { out } = await run(Access, ['k3x9q2', '-o', 'json']);
    expect(JSON.parse(out)).toEqual({ keys });
  });

  it('says so when nothing is published', async () => {
    api.post.mockResolvedValue({ keys: [] });
    expect((await run(Access, ['k3x9q2'])).out).toContain(
      'No address of it is published now',
    );
  });
});

describe('flui stack instance sleep and wake', () => {
  const asleep = {
    ...instance,
    state: 'asleep',
    asleep: { since: '2027-01-02T00:00:00.000Z', by: 'idle', stopped: true },
  };

  it('stops it once somebody agrees, and says how to wake it', async () => {
    jest.mocked(confirmPrompt).mockResolvedValueOnce(false);
    expect((await run(Sleep, ['k3x9q2'])).out).toContain('Nothing changed');
    expect(sent()).toEqual([]);
    jest.mocked(confirmPrompt).mockResolvedValueOnce(true);
    api.post.mockResolvedValue(asleep);
    const { out } = await run(Sleep, ['k3x9q2']);
    expect(sent()).toEqual([['post', `${AT}/sleep`, undefined]]);
    expect(out).toContain('nobody was visiting it');
    expect(out).toContain('Its data is kept');
    expect(out).toContain('flui stack instance wake');
  });

  it('asks nothing in CI, and answers with the instance', async () => {
    api.post.mockResolvedValue(asleep);
    const { out } = await run(Sleep, ['k3x9q2', '-o', 'json']);
    expect(JSON.parse(out).state).toBe('asleep');
    expect(confirmPrompt).not.toHaveBeenCalled();
  });

  it('wakes it, and follows it until it is ready', async () => {
    states = ['preparing', 'ready', 'ready'];
    const { exit } = await run(Wake, ['k3x9q2']);
    expect(sent()).toEqual([['post', `${AT}/wake`, undefined]]);
    expect(exit).toBe(0);
  });

  it('fails when it went back to sleep, with the reason', async () => {
    seen = { ...asleep, lastError: 'There is no room on this cluster.' };
    const { out, exit } = await run(Wake, ['k3x9q2']);
    expect(out).toContain('There is no room on this cluster.');
    expect(out).toContain('flui stack instance wake');
    expect(exit).toBe(1);
  });
});

describe('flui stack instance delete with a last backup', () => {
  const PLAN = {
    possible: true,
    reason: null as string | null,
    databases: [{ name: 'db', destination: 'Backups' }],
    notKept: ['The data of "api".'],
    keptUntil: '2027-01-31T00:00:00.000Z',
  };
  const planned = (lastBackup: object) => {
    const get = api.get.getMockImplementation();
    api.get.mockImplementation(async (path: string) => {
      const found = await get(path);
      return path.endsWith('/removal-preview')
        ? { ...found, lastBackup }
        : found;
    });
  };
  const waiting = (state: string, reason: string | null) => ({
    ...instance,
    state: 'removal_blocked',
    lastBackup: {
      state,
      reason,
      databases: [{ name: 'db', destination: 'Backups', stored: false }],
      automatic: false,
    },
  });

  it('says what is kept, where and until when, and what is not, before it asks', async () => {
    planned(PLAN);
    jest.mocked(confirmPrompt).mockResolvedValueOnce(true);
    states = ['removing', 'removed', 'removed'];
    const { out } = await run(Delete, ['k3x9q2', '--last-backup']);
    expect(out).toContain('db  in Backups');
    expect(out).toContain('The data of "api".');
    expect(out).toContain('Nothing is removed until that is stored');
    expect(sent()).toEqual([['delete', AT, { data: { lastBackup: true } }]]);
  });

  it('only says that it could be made when nobody asks for it', async () => {
    planned(PLAN);
    jest.mocked(confirmPrompt).mockResolvedValueOnce(false);
    const { out } = await run(Delete, ['k3x9q2']);
    expect(out).toContain('--last-backup');
    expect(out).not.toContain('Not kept');
  });

  it('removes nothing when none can be made', async () => {
    planned({ ...PLAN, possible: false, reason: 'There is no storage.' });
    const { out, exit } = await run(Delete, [
      'k3x9q2',
      '--last-backup',
      '--yes',
    ]);
    expect(out).toContain('No last backup can be made. There is no storage.');
    expect(exit).toBe(1);
    expect(sent()).toEqual([]);
  });

  it('removes nothing with a Flui that says nothing of it, nor without showing why', async () => {
    planned(undefined);
    const flags = ['k3x9q2', '--last-backup', '--yes'];
    const old = await run(Delete, flags);
    expect(old.out).toContain('update it first');
    expect(old.exit).toBe(1);
    await expect(Delete.run([...flags, '-o', 'json'])).rejects.toThrow(
      /Nothing was removed.*update it first/,
    );
    planned({ ...PLAN, possible: false, reason: 'There is no storage.' });
    await expect(Delete.run([...flags, '-o', 'json'])).rejects.toThrow(
      'Nothing was removed. There is no storage.',
    );
    expect(sent()).toEqual([]);
  });

  it('says what to choose when it could not be made, and never to give up', async () => {
    planned(PLAN);
    seen = waiting('blocked', 'It could not be made after 3 tries.');
    const { out, exit } = await run(Delete, [
      'k3x9q2',
      '--last-backup',
      '--yes',
    ]);
    expect(out).toContain('Nothing of shop-k3x9q2 was removed');
    expect(out).toContain('after 3 tries');
    expect(out).toContain('--no-last-backup');
    expect(out).not.toContain('abandon');
    expect(exit).toBe(1);
  });

  it('goes without one, and does not wait for an instance that wakes up first', async () => {
    states = ['removing', 'removed', 'removed'];
    await run(Delete, ['k3x9q2', '--no-last-backup', '--yes']);
    expect(sent()).toEqual([['delete', AT, { data: { lastBackup: false } }]]);
    planned({ ...PLAN, reason: 'It is woken first.' });
    api.delete.mockResolvedValue({
      ...waiting('waking', null),
      state: 'preparing',
    });
    const { out, exit } = await run(Delete, [
      'k3x9q2',
      '--last-backup',
      '--yes',
    ]);
    expect(out).toContain('wakes up first');
    expect(exit).toBe(0);
  });

  it('is shown on the instance', async () => {
    seen = waiting('going', 'The database did not answer.');
    const { out } = await run(Show, ['k3x9q2']);
    expect(out).toContain('nothing is removed until it is stored');
    expect(out).toContain('db  not stored yet  in Backups');
    expect(out).toContain('The database did not answer.');
  });
});

describe('flui stack instance delete', () => {
  it('shows what goes away, asks, and waits until it is gone', async () => {
    jest.mocked(confirmPrompt).mockResolvedValueOnce(false);
    const { out } = await run(Delete, ['k3x9q2']);
    expect(out).toContain('db  postgres');
    expect(out).toContain('uploads of api  12 MB');
    expect(out).toContain('Nothing was removed');
    expect(sent()).toEqual([]);

    jest.mocked(confirmPrompt).mockResolvedValueOnce(true);
    states = ['removing', 'removed', 'removed'];
    const done = await run(Delete, ['k3x9q2']);
    expect(sent()).toEqual([['delete', AT, undefined]]);
    expect(done.out).toContain('shop-k3x9q2 is gone');
    expect(done.exit).toBe(0);
  });

  it('fails with what is left when it cannot be removed', async () => {
    seen = {
      ...instance,
      state: 'removal_blocked',
      lastError: 'The cluster does not answer.',
      remains: [
        {
          kind: 'volume',
          name: 'uploads',
          where: 'prod',
          reason: null,
          leftToYou: false,
        },
      ],
    };
    const { out, exit } = await run(Delete, ['k3x9q2', '--yes']);
    expect(out).toContain('volume uploads (prod)');
    expect(out).toContain('flui stack instance abandon k3x9q2');
    expect(exit).toBe(1);
  });

  it('gives up a removal only once the code is typed', async () => {
    jest.mocked(confirmByTypingPrompt).mockResolvedValueOnce(false);
    expect((await run(Abandon, ['k3x9q2'])).out).toContain('Nothing changed');
    expect(sent()).toEqual([]);
    jest.mocked(confirmByTypingPrompt).mockResolvedValueOnce(true);
    await run(Abandon, ['k3x9q2']);
    expect(jest.mocked(confirmByTypingPrompt).mock.calls[1][1]).toBe('k3x9q2');
    expect(sent()).toEqual([['post', `${AT}/abandon`, undefined]]);
  });
});

describe('flui stack instance limits', () => {
  it('shows what is set, the default and the range', async () => {
    const { out } = await run(Limits, []);
    expect(out).toMatch(/Instances in this installation\s+10\s+20\s+0 to 500/);
    expect(out).toMatch(/Longest life, extensions included\s+14d\s+14d/);
    expect(out).toContain('lasts 3d when nobody says');
    expect(sent()).toEqual([]);
  });

  it('keeps what was set before, and leaves out what follows its default', async () => {
    await run(Limits, [
      '--per-stack',
      '5',
      '--memory',
      '16GiB',
      '--max-life',
      '7d',
    ]);
    expect(sent()).toEqual([
      [
        'put',
        '/stack-instance-settings',
        { perStack: 5, perInstallation: 10, memoryMi: 16384, maxHours: 168 },
      ],
    ]);
    api.put.mockClear();
    await run(Limits, ['--reset', 'per-installation']);
    expect(sent()).toEqual([['put', '/stack-instance-settings', {}]]);
  });

  it('refuses a number out of the range, in the units it was given in', async () => {
    const { failure } = await run(Limits, ['--max-life', '60d']);
    expect(failure).toBe('--max-life goes from 1h to 30d.');
    expect(sent()).toEqual([]);
  });

  it('has them fall asleep only when told after how long, and never again on reset', async () => {
    const known = (now: number | null) => ({
      ...settings,
      perInstallation: 20,
      sleepAfterHours: now,
      defaults: { ...LIMITS, sleepAfterHours: null },
      ranges: { ...settings.ranges, sleepAfterHours: { min: 1, max: 336 } },
    });
    const answering = (value: object) =>
      api.get.mockImplementation(async () => value);
    answering(known(null));
    expect((await run(Limits, [])).out).toMatch(
      /Falls asleep without visits after\s+never\s+never\s+1h to 14d/,
    );
    await run(Limits, ['--sleep-after', '8h']);
    answering(known(8));
    await run(Limits, ['--reset', 'sleep-after']);
    expect(sent().map(([, , body]) => body)).toEqual([
      { sleepAfterHours: 8 },
      {},
    ]);
  });

  it('lets instances be open to anybody only when told, and says it', async () => {
    const known = (openAddresses: boolean) => ({
      ...settings,
      perInstallation: 20,
      openAddresses,
      defaults: { ...LIMITS, openAddresses: false },
    });
    const answering = (value: object) =>
      api.get.mockImplementation(async () => value);
    expect((await run(Limits, [])).out).not.toContain('without a sign-in');
    answering(known(false));
    expect((await run(Limits, [])).out).toMatch(
      /May be open without a sign-in\s+no\s+no/,
    );
    await run(Limits, ['--open-addresses']);
    answering(known(true));
    await run(Limits, ['--per-stack', '5']);
    await run(Limits, ['--reset', 'open-addresses']);
    expect(sent().map(([, , body]) => body)).toEqual([
      { openAddresses: true },
      { openAddresses: true, perStack: 5 },
      {},
    ]);
  });

  it('says that what a project set has no effect once the installation turned it off', async () => {
    const usual = api.get.getMockImplementation();
    const off = {
      ...settings,
      openAddresses: false,
      defaults: { ...LIMITS, openAddresses: false },
    };
    api.get.mockImplementation(async (path: string) =>
      path === '/stack-instance-settings' ? off : usual(path),
    );
    own = { openAddresses: true };
    const { out } = await run(Limits, ['--project', 'web-team']);
    expect(out).toMatch(/May be open without a sign-in\s+no effect\s+no/);
  });

  it('says an installation that has no sleep must be updated first', async () => {
    const shown = await run(Limits, []);
    expect(shown.out).not.toContain('asleep');
    const { failure } = await run(Limits, ['--sleep-after', '8h']);
    expect(failure).toContain('no --sleep-after');
    expect(sent()).toEqual([]);
  });

  it('sets one project apart, and lets it follow the installation again', async () => {
    own = { perProject: 2 };
    const at = ['--project', 'web-team'];
    expect((await run(Limits, at)).out).toMatch(
      /Instances of one project\s+2\s+5/,
    );
    await run(Limits, [...at, '--cpu', '500m']);
    await run(Limits, [...at, '--reset', 'per-project']);
    expect(sent()).toEqual([
      [
        'patch',
        '/projects/p1',
        { instanceLimits: { perProject: 2, cpuMillicores: 500 } },
      ],
      ['patch', '/projects/p1', { instanceLimits: null }],
    ]);
  });
});

describe('flui stack instance promote', () => {
  const version = (digest: string, revisionNumber = 1) => ({
    revisionNumber,
    digest: `sha256:${digest}`,
    commitSha: null,
  });
  const answer = (name: string, from: string, to: string, over = {}) => ({
    possible: true,
    from: { id: `${name}-i`, name: `${name}-k3x9q2`, version: version(from) },
    to: { id: name, name, version: version(to, 4) },
    refusals: [],
    confirmation: null,
    warnings: [],
    keeps: ['variables'],
    differences: {
      variablesOnlyOnSource: [],
      variablesOnlyHere: [],
      settings: [],
    },
    alsoToRelease: [],
    ...over,
  });
  let previews: Record<string, any>;
  beforeEach(() => {
    seen = {
      ...instance,
      stackId: 's1',
      components: ['web', 'api', 'db'].map((name) => ({
        applicationId: `${name}-i`,
        name,
        status: 'running',
      })),
    };
    previews = {
      web: answer('web', 'aa', 'bb', {
        warnings: ['web has one copy.', 'Tried with another api.'],
        noted: [
          { code: 'SAME_IMAGE', message: 'web has one copy.' },
          { code: 'OTHERS_NOT_RELEASED', message: 'Tried with another api.' },
        ],
        alsoToRelease: [
          { fromApplicationId: 'api-i', applicationId: 'api', name: 'api' },
        ],
      }),
      api: answer('api', 'cc', 'dd'),
      db: answer('db', 'ee', 'ee'),
    };
    const others = api.get.getMockImplementation();
    api.get.mockImplementation(async (path: string) => {
      const [, name] = /^\/applications\/(\w+)\/promote\//.exec(path) ?? [];
      if (name) return previews[name];
      if (path === '/projects/p1/stacks/s1') {
        return {
          ...SHOP,
          components: ['web', 'api', 'db'].map((c) => ({
            name: c,
            applications: [{ id: c, name: c, slug: c, componentName: c }],
          })),
        };
      }
      return others(path);
    });
    api.post.mockResolvedValue({ id: 'op1' });
  });

  it('releases every component that differs, with the image it showed', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(true);
    const { out, failure, exit } = await run(Promote, ['k3x9q2']);
    expect(failure).toBeUndefined();
    expect(sent()).toEqual([
      [
        'post',
        '/applications/web/promote/web-i',
        { revisionNumber: 1, digest: 'sha256:aa' },
      ],
      [
        'post',
        '/applications/api/promote/api-i',
        { revisionNumber: 1, digest: 'sha256:cc' },
      ],
    ]);
    expect(out).toContain('web has one copy.');
    expect(out).not.toContain('Tried with another api.');
    expect(exit).toBe(0);
  });

  it('leaves out one whose exact image is not on record, and says so', async () => {
    previews.db.from.version.digest = null;
    previews.db.possible = false;
    const { out, exit } = await run(Promote, ['k3x9q2', '--yes']);
    expect(out).toMatch(/no record of their exact image: db/);
    expect(sent()).toHaveLength(2);
    expect(exit).toBe(0);
  });

  it('says what is left when only one is asked for', async () => {
    const { out } = await run(Promote, [
      'k3x9q2',
      '--component',
      'web',
      '--dry-run',
    ]);
    expect(out).toContain('Tried with another api.');
    expect(sent()).toEqual([]);
    expect(
      (await run(Promote, ['k3x9q2', '--component', 'nope'])).failure,
    ).toMatch(/no component "nope"/);
  });

  it('starts nothing when one of them is refused', async () => {
    previews.api = answer('api', 'cc', 'dd', {
      possible: false,
      refusals: [{ code: 'FROM_PULL_REQUEST', message: 'Built for a pull.' }],
    });
    const { out, exit } = await run(Promote, ['k3x9q2', '--yes']);
    expect(out).toContain('Built for a pull.');
    expect(out).toContain('Nothing was released');
    expect(exit).toBe(1);
    expect(sent()).toEqual([]);
  });

  it('stops at the first that fails, and says which are done and which are not', async () => {
    api.post
      .mockResolvedValueOnce({ id: 'op1' })
      .mockRejectedValueOnce(new Error('It changed meanwhile.'));
    const { out, exit } = await run(Promote, ['k3x9q2', '--yes']);
    expect(out).toContain('web  release started');
    expect(out).toContain('api  not released: It changed meanwhile.');
    expect(out).toContain('only part of what was tried together');
    expect(exit).toBe(1);

    api.post.mockReset().mockRejectedValueOnce(new Error('Busy.'));
    const unasked = await run(Promote, ['k3x9q2', '-o', 'json']);
    expect(unasked.failure).toMatch(/add --yes/);
    expect(sent()).toHaveLength(0);
    const json = await run(Promote, ['k3x9q2', '--yes', '-o', 'json']);
    expect(JSON.parse(json.out).released).toEqual([
      {
        component: 'web',
        applicationId: 'web',
        operationId: null,
        error: 'Busy.',
      },
      {
        component: 'api',
        applicationId: 'api',
        operationId: null,
        error: 'Not asked for.',
      },
    ]);
    expect(sent()).toHaveLength(1);
  });

  it('asks a person about what Flui does not know', async () => {
    previews.web.confirmation = { code: 'X', message: 'Not on record.' };
    const refused = await run(Promote, ['k3x9q2', '--yes']);
    expect(refused.failure).toMatch(/Not on record.*--accept-unknown/);
    expect(sent()).toEqual([]);
    await run(Promote, ['k3x9q2', '--yes', '--accept-unknown-build-values']);
    expect(sent()[0][2]).toMatchObject({ acceptUnknownBuildValues: true });
  });

  it('has nothing to do when the stack runs the same', async () => {
    previews.web = answer('web', 'aa', 'aa');
    previews.api = answer('api', 'cc', 'cc');
    const { out, exit } = await run(Promote, ['k3x9q2']);
    expect(out).toContain('Nothing to release');
    expect(exit).toBe(0);
  });
});

describe('with the data of the original', () => {
  const REAL = `${NEW}/from-production`;
  const confirmed = { confirm: 'Shop', withoutAnonymization: true };

  it('is shown, accepted as it is, and confirmed by typing the name', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(true);
    jest.mocked(confirmByTypingPrompt).mockResolvedValue(true);
    const { out, failure } = await run(Create, [
      ...['shop', '--with-data', '--data-key', 'api.SALT_KEY=reencrypt'],
    ]);
    expect(failure).toBeUndefined();
    expect(out).toContain('with its real data');
    expect(out).toContain('db  postgres 17, 12 tables, 300');
    expect(out).toContain('no step is declared as anonymizing it');
    expect(out).toContain('api.SALT_KEY');
    expect(jest.mocked(confirmByTypingPrompt).mock.calls[0][1]).toBe('Shop');
    const dataKeys = [{ component: 'api', name: 'SALT_KEY', use: 'reencrypt' }];
    expect(sent()).toMatchObject([
      ['post', `${REAL}/plan`, { dataKeys, databases: [] }],
      ['post', REAL, { ...confirmed, dataKeys, databases: WHOLE, via: 'cli' }],
    ]);
  });

  it('says what starts empty, and copies or leaves what it is told to', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(false);
    const { out } = await run(Create, ['shop', '--with-data']);
    expect(out).toMatch(
      /starts empty[\s\S]*cache {2}redis {2}--data cache=copy/,
    );
    const flags = [
      ...['--with-data', '--data', 'cache=copy', '--data', 'db=empty'],
      ...['--confirm', 'Shop', '--yes'],
    ];
    const databases = [
      { component: 'cache', use: 'copy' },
      { component: 'db', use: 'empty' },
    ];
    for (const [Cmd, ref] of [
      [Create, 'shop'],
      [RecreateData, 'k3x9q2'],
    ] as const) {
      api.post.mockClear();
      expect((await run(Cmd, [ref, ...flags])).failure).toBeUndefined();
      expect(sent().map(([, , body]) => body)).toMatchObject([
        { databases },
        { databases: [...databases].reverse() },
      ]);
    }
    for (const [Cmd, ref] of [
      [Create, 'shop'],
      [RecreateData, 'k3x9q2'],
    ] as const) {
      api.post.mockClear();
      await run(Cmd, [ref, ...flags, '-o', 'json']);
      expect(made()[0][2]).toMatchObject({
        databases: [...databases].reverse(),
      });
    }
  });

  describe.each([
    ['messages', 'kafka', 'its messages', /its messages.*send email, charge/],
    ['approximate', 'files', 'its files', /its files while it.*same moment/],
  ])('and %s', (confirm, engine, along, said) => {
    const EVENTS = { component: 'events', use: 'empty' };
    beforeEach(() => {
      const held = { engine, uses: USES, confirm };
      const answered = api.post.getMockImplementation();
      api.post.mockImplementation(async (path: string, body: never) => {
        const said = await answered(path, body);
        const plan = said?.realData ?? said;
        if (!plan?.choices) return said;
        const asked = (
          body as { databases?: Array<typeof EVENTS> }
        ).databases?.find((d) => d.component === 'events');
        plan.choices = [
          ...plan.choices,
          { ...EVENTS, use: asked?.use ?? 'empty', ...held },
        ];
        return said;
      });
    });
    const COPIED = { component: 'events', use: 'copy', confirm };

    it('has them only when a person says that they know what they are', async () => {
      jest.mocked(confirmByTypingPrompt).mockResolvedValue(true);
      jest.mocked(confirmPrompt).mockResolvedValue(true);
      const { out } = await run(Create, ['shop', '--with-data']);
      expect(out).toContain(`--data events=${confirm} takes ${along} along`);
      expect(made()[0][2].databases).toEqual([...WHOLE, EVENTS]);
      const asked = ['--with-data', '--data', 'events=copy'];
      for (const [Cmd, ref] of [
        [Create, 'shop'],
        [RecreateData, 'k3x9q2'],
      ] as const) {
        api.post.mockClear();
        jest.mocked(confirmPrompt).mockClear();
        await run(Cmd, [ref, ...asked]);
        const [[question]] = jest.mocked(confirmPrompt).mock.calls;
        expect(question).toContain('events: this copies');
        expect(question).toMatch(said);
        expect(made()[0][2].databases).toEqual([...WHOLE, COPIED]);
      }
      api.post.mockClear();
      jest.mocked(confirmPrompt).mockResolvedValueOnce(false);
      await run(Create, ['shop', ...asked]);
      expect(made()).toEqual([]);
    });

    it('is told by name when nobody is asked', async () => {
      const flags = ['--with-data', '--confirm', 'Shop', '--yes'];
      const { failure } = await run(Create, [
        ...['shop', ...flags, '--data', 'events=copy'],
      ]);
      expect(failure).toContain(`--data events=${confirm}`);
      expect(made()).toEqual([]);
      for (const json of [[], ['-o', 'json']]) {
        api.post.mockClear();
        await run(Create, [
          ...['shop', ...flags, '--data', `events=${confirm}`, ...json],
        ]);
        expect(made()[0][2].databases).toEqual([...WHOLE, COPIED]);
      }
      // Whoever reads JSON is told by the API.
      api.post.mockClear();
      await run(Create, [
        ...['shop', ...flags, '--data', 'events=copy', '-o', 'json'],
      ]);
      expect(made()[0][2].databases).toEqual([
        ...WHOLE,
        { component: 'events', use: 'copy' },
      ]);
    });
  });

  it('can start from a backup or a moment, and shows it before', async () => {
    const past = {
      from: 'backup',
      artifactId: 'b1',
      at: '2026-12-20T12:00:00.000Z',
    };
    const { out, failure } = await run(Create, [
      ...['shop', '--with-data', '--data', 'db=backup@2026-12-20T12:00:00Z'],
      ...['--confirm', 'Shop', '--not-anonymized', '--yes'],
    ]);
    expect(failure).toBeUndefined();
    expect(out).toContain(
      'from the backup taken 2026-12-20T10:00:00Z, as it was 2026-12-20T12:00:00Z',
    );
    expect(out).toContain('--data db=backup:<id> or db=backup@<moment>');
    const [asked, made] = sent().map(([, , body]) => body.databases);
    expect(asked).toEqual([
      {
        component: 'db',
        use: 'copy',
        from: 'backup',
        at: '2026-12-20T12:00:00Z',
      },
    ]);
    expect(made).toContainEqual({ component: 'db', use: 'copy', ...past });
  });

  it('can start from a backup that is taken for it', async () => {
    const { out, failure } = await run(Create, [
      ...['shop', '--with-data', '--data', 'db=backup:new'],
      ...['--confirm', 'Shop', '--not-anonymized', '--yes'],
    ]);
    expect(failure).toBeUndefined();
    expect(out).toContain('from a new backup, taken first');
    const asked = { component: 'db', use: 'copy', from: 'backup', fresh: true };
    const [plan, made] = sent().map(([, , body]) => body.databases);
    expect(plan).toEqual([asked]);
    expect(made).toContainEqual(asked);
  });

  it('says how to take along what starts empty, and nothing where it cannot go', async () => {
    const cache = REAL_PLAN.choices.find((c) => c.component === 'cache');
    const shown = async (origins?: string[]) => {
      Object.assign(cache, { origins });
      return (await run(Create, ['shop', '--with-data', '--plan'])).out;
    };
    expect(await shown(['live'])).toContain('--data cache=copy takes it along');
    expect(await shown(['backup'])).toContain('--data cache=backup takes it');
    expect(await shown([])).not.toContain('--data cache=');
    Object.assign(cache, { origins: undefined });
  });

  it('shows a backup to the last digit of its time, and which only holds what was saved', async () => {
    const { out } = await run(Create, [
      ...[
        'shop',
        '--with-data',
        '--data',
        'db=backup@2026-12-20T12:00:00.125Z',
      ],
      ...['--confirm', 'Shop', '--not-anonymized', '--yes'],
    ]);
    expect(out).toContain('as it was 2026-12-20T12:00:00.125Z');
    expect(out).toMatch(/b0 {2}2026-12-19T10:00:00\.250Z {2}only as it was/);
    expect(out).toMatch(/b1 {2}2026-12-20T10:00:00Z\n/);
  });

  describe('from a backup nobody can tell the size of', () => {
    const FROM = ['shop', '--with-data', '--data', 'db=backup:b1'];
    beforeEach(() => {
      real = { bytes: 0, uncheckedBackups: ['db'] };
      tty(true);
    });

    it('asks once more, and says what goes first', async () => {
      jest.mocked(confirmPrompt).mockResolvedValue(true);
      jest.mocked(confirmByTypingPrompt).mockResolvedValue(true);
      const { out } = await run(Create, FROM);
      expect(out).toContain('of a size nobody can tell');
      expect(jest.mocked(confirmPrompt).mock.calls.flat().join(' ')).toMatch(
        /backup of db fits .* is removed first, and does not come back/,
      );
      expect(sent().at(-1)[2]).toMatchObject({ uncheckedBackups: true });
    });

    it('sends the flag for it when nobody is asked', async () => {
      await run(Create, [
        ...FROM,
        ...['--confirm', 'Shop', '--not-anonymized', '--yes'],
        '--unchecked-backup',
      ]);
      expect(sent().at(-1)[2]).toMatchObject({ uncheckedBackups: true });
    });
  });

  describe('with the original stopped', () => {
    const STOP = {
      possible: true,
      minutes: 4,
      mostMinutes: 15,
      applications: ['api', 'web'],
      reason: null as string | null,
      notes: ['Files and databases are then of one moment.'],
    };
    const ASKED = ['shop', '--with-data', '--stop-original'];
    const SAID = ['--confirm', 'Shop', '--not-anonymized', '--yes'];
    beforeEach(() => {
      real = { stop: STOP };
      tty(true);
    });

    it('is in the plan, and not done unless it is asked for', async () => {
      const { out } = await run(Create, ['shop', '--with-data', '--plan']);
      expect(out).toContain('With --stop-original 4');
      expect(out).toContain('Files and databases are then of one moment.');
      await run(Create, ['shop', '--with-data', ...SAID]);
      expect(made()[0][2]).not.toHaveProperty('stopOriginal');
    });

    it('asks once more, and says what stops and for how long', async () => {
      jest.mocked(confirmPrompt).mockResolvedValue(true);
      jest.mocked(confirmByTypingPrompt).mockResolvedValue(true);
      await run(Create, [...ASKED, '4']);
      expect(jest.mocked(confirmPrompt).mock.calls.flat().join(' ')).toContain(
        'api, web of the original will not answer for about 4 minutes. After 15 they start again all the same, unless Flui itself stops, or one that keeps files does not close, which is waited for up to an hour. Stop them?',
      );
      expect(made()[0][2]).toMatchObject({ stopOriginal: 4 });
      api.post.mockClear();
      jest
        .mocked(confirmPrompt)
        .mockImplementation(async (said) => !said.includes('Stop them?'));
      await run(Create, [...ASKED, '4']);
      expect(made()).toEqual([]);
    });

    it('is said by its minutes when nobody is asked, on every way to copy', async () => {
      for (const [Cmd, ref] of [
        [Create, 'shop'],
        [RecreateData, 'k3x9q2'],
      ] as const) {
        api.post.mockClear();
        await run(Cmd, [ref, ...ASKED.slice(1), '6', ...SAID]);
        expect(made()[0][2]).toMatchObject({ stopOriginal: 6 });
      }
    });

    it.each([
      ['it would take longer', STOP, '3', '--stop-original 4'],
      [
        'it cannot be',
        { ...STOP, possible: false, reason: 'No files are copied.' },
        '4',
        'No files are copied.',
      ],
    ])('is not sent when %s', async (_what, stop, minutes, why) => {
      real = { stop };
      const { failure } = await run(Create, [...ASKED, minutes, ...SAID]);
      expect(failure).toContain(why);
      expect(made()).toEqual([]);
    });

    it('is needed for files Flui does not recognise, which is said before anything is asked', async () => {
      const uploads = { component: 'uploads', engine: 'unrecognised' };
      const more = { uses: USES, confirm: null, onlyStopped: true };
      const answered = api.post.getMockImplementation();
      api.post.mockImplementation(async (path: string, body: any) => {
        const said = await answered(path, body);
        const plan = said?.realData ?? said;
        if (!plan?.choices) return said;
        const { use = 'empty' } =
          body.databases?.find(
            (d: { component: string }) => d.component === 'uploads',
          ) ?? {};
        plan.choices = [...plan.choices, { ...uploads, ...more, use }];
        return said;
      });
      const { out } = await run(Create, ['shop', '--with-data', '--plan']);
      expect(out).toContain(
        '--data uploads=copy with --stop-original takes it along',
      );
      const stopRefused = 'You may not stop "api".';
      Object.assign(more, { stopRefused });
      const cannot = await run(Create, ['shop', '--with-data', '--plan']);
      expect(cannot.out).toContain(`which it cannot be now: ${stopRefused}`);
      expect(cannot.out).not.toContain('--data uploads=copy');
      Object.assign(more, { stopRefused: null });
      const asked = ['shop', '--with-data', '--data', 'uploads=copy'];
      const { failure } = await run(Create, asked);
      expect(failure).toContain('--stop-original 4');
      expect(failure).toContain('--data uploads=empty');
      expect(confirmPrompt).not.toHaveBeenCalled();
      expect(made()).toEqual([]);
      await run(Create, [...asked, '--stop-original', '4', ...SAID]);
      expect(made()[0][2]).toMatchObject({
        stopOriginal: 4,
        databases: expect.arrayContaining([
          { component: 'uploads', use: 'copy' },
        ]),
      });
    });

    it('is said of the copy while it lasts, and when it should be over', async () => {
      const copied = {
        askedAt: END,
        copiedAt: null,
        state: 'copying',
        saved: false,
        databases: [],
        notAnonymized: true,
      };
      const until = (minutes: number) => ({
        since: new Date().toISOString(),
        until: new Date(Date.now() + minutes * 60_000).toISOString(),
      });
      const shown = async (originalStopped: object | null) => {
        seen = { ...instance, realData: { ...copied, originalStopped } };
        return (await run(Show, ['k3x9q2'])).out;
      };
      expect(await shown(until(10))).toContain(
        'The original is stopped for it',
      );
      expect(await shown(until(-1))).toContain('may still be stopped');
      expect(await shown(null)).not.toContain('stopped for it');
    });
  });

  it('wants to be told whether a component is copied or starts empty', async () => {
    for (const data of ['cache', 'cache=yes', '=copy', 'db=backup@']) {
      const { failure } = await run(Create, [
        ...['shop', '--with-data', '--data', data],
      ]);
      expect(failure).toContain(
        '--data takes a component and one of copy, empty',
      );
    }
    expect(sent()).toEqual([]);
  });

  it('is not copied when either question is answered no', async () => {
    jest.mocked(confirmPrompt).mockResolvedValueOnce(false);
    expect((await run(Create, ['shop', '--with-data'])).out).toContain(
      'Nothing was made',
    );
    jest.mocked(confirmPrompt).mockResolvedValue(true);
    jest.mocked(confirmByTypingPrompt).mockResolvedValue(false);
    await run(Create, ['shop', '--with-data']);
    expect((await run(RecreateData, ['k3x9q2', '--with-data'])).out).toContain(
      'Nothing changed',
    );
    expect(made()).toEqual([]);
  });

  it('needs the name on the command line when nobody is asked', async () => {
    for (const [Cmd, ref] of [
      [Create, 'shop'],
      [RecreateData, 'k3x9q2'],
    ] as const) {
      const { failure } = await run(Cmd, [ref, '--with-data', '--yes']);
      expect(failure).toContain('add --confirm');
    }
    expect(sent()).toEqual([]);
    const flags = ['--with-data', '--confirm', 'Shop', '--yes', '-o', 'json'];
    await run(Create, ['shop', ...flags]);
    expect(made()).toMatchObject([
      ['post', REAL, { confirm: 'Shop', withoutAnonymization: false }],
    ]);
    expect(confirmPrompt).not.toHaveBeenCalled();
  });

  it('names the backup the plan showed when nobody chose one, asked or not', async () => {
    const seen = { from: 'backup', artifactId: 'b1' };
    const [database, cache] = REAL_PLAN.choices;
    const answer = api.post.getMockImplementation();
    api.post.mockImplementation(async (path: string, body: object) => {
      const given = await answer(path, body);
      const choices = [{ ...database, ...seen }, cache];
      if (!path.endsWith('/plan')) return given;
      return 'realData' in given
        ? { ...given, realData: { ...given.realData, choices } }
        : { ...given, choices };
    });
    const flags = ['--with-data', '--confirm', 'Shop', '--not-anonymized'];
    for (const how of [['--yes'], ['--yes', '-o', 'json']]) {
      await run(Create, ['shop', ...flags, ...how]);
      await run(RecreateData, ['k3x9q2', ...flags, ...how]);
    }
    const said = [
      { component: 'db', use: 'copy', ...seen },
      { component: 'cache', use: 'empty' },
    ];
    expect(made().map(([, , body]) => body.databases)).toEqual(
      Array(4).fill(said),
    );
  });

  it('takes the place of the data an instance has', async () => {
    const { out, exit } = await run(RecreateData, [
      ...['k3x9q2', '--with-data', '--not-anonymized'],
      ...['--confirm', 'Shop', '--yes'],
    ]);
    expect(out).toContain('is lost');
    expect(exit).toBe(0);
    expect(sent()).toEqual([
      [
        'post',
        `${AT}/recreate-from-production/plan`,
        { dataKeys: [], databases: [] },
      ],
      [
        'post',
        `${AT}/recreate-from-production`,
        { ...confirmed, dataKeys: [], databases: WHOLE },
      ],
    ]);
  });

  it('stops at what cannot be copied', async () => {
    api.post.mockResolvedValueOnce({
      ...REAL_PLAN,
      refused: [{ component: 'db', field: null, reason: 'It is too big.' }],
    });
    const { out, exit } = await run(RecreateData, ['k3x9q2', '--with-data']);
    expect(out).toContain('db: It is too big.');
    expect(exit).toBe(1);
    expect(made()).toEqual([]);
  });

  it('is said of an instance for as long as it is in it', async () => {
    const real = {
      askedAt: END,
      copiedAt: END,
      state: 'ready',
      saved: false,
      databases: [{ name: 'db', checkedBy: [] }],
      notAnonymized: true,
    };
    seen = { ...instance, realData: real };
    expect((await run(Show, ['k3x9q2'])).out).toContain(
      'It holds data as it is in the original',
    );
    expect((await run(List, [])).out).toContain('real data');
    seen = { ...instance, realData: { ...real, state: 'saved', saved: true } };
    expect((await run(Show, ['k3x9q2'])).out).toContain(
      'what was saved of the copy is still there',
    );
    expect((await run(List, [])).out).toContain('real data');
    seen = {
      ...instance,
      state: 'failed',
      realData: { ...real, state: 'cleared', databases: [] },
    };
    const { out } = await run(Create, ['shop', '--yes']);
    expect(out).toContain(
      'recreate-data k3x9q2 --project web-team --with-data',
    );
    expect((await run(List, [])).out).not.toContain('real data');
  });

  it('names what started empty by choice, in words and in JSON', async () => {
    const choices = [
      { component: 'db', use: 'copy' },
      { component: 'cache', use: 'empty' },
    ];
    const realData = {
      askedAt: END,
      copiedAt: END,
      state: 'ready',
      saved: false,
      choices,
      databases: [{ name: 'db', checkedBy: [] }],
      notAnonymized: true,
    };
    seen = { ...instance, realData };
    expect((await run(Show, ['k3x9q2'])).out).toContain('Started empty: cache');
    const { out } = await run(Show, ['k3x9q2', '-o', 'json']);
    expect(JSON.parse(out).realData.choices).toEqual(choices);
  });

  it('wants to be told what to do with a key', async () => {
    for (const key of ['api.SALT_KEY', 'api.SALT_KEY=keep', 'SALT_KEY=new']) {
      const { failure } = await run(Create, [
        ...['shop', '--with-data', '--data-key', key],
      ]);
      expect(failure).toContain('--data-key takes');
    }
  });
});
