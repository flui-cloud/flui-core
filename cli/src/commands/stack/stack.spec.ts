jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('ora', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../../lib/config-storage', () => ({
  ConfigStorage: jest.fn().mockImplementation(() => ({
    getApiUrlOrThrow: () => 'https://api.example.test/api/v1',
    getApiKeyOrThrow: () => 'key',
  })),
}));
jest.mock('../../lib/context-banner', () => ({
  printContextBanner: jest.fn(),
}));
jest.mock('../../lib/flui-command', () => ({
  fluiCommand: (command: string) => `flui ${command}`,
}));
jest.mock('../../lib/prompts', () => ({
  confirmPrompt: jest.fn(),
  confirmByTypingPrompt: jest.fn(),
  promptMaskedInput: jest.fn(),
}));
jest.mock('../../lib/resolve-cluster', () => ({
  resolveClusterRef: async () => ({ id: 'c1', name: 'prod' }),
}));
const api = {
  get: jest.fn(),
  post: jest.fn(),
  put: jest.fn(),
  patch: jest.fn(),
  delete: jest.fn(),
};
jest.mock('../../lib/api-client', () => ({
  ApiClient: jest.fn().mockImplementation(() => api),
}));

import { stackLines } from '../../lib/stack-view';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { confirmPrompt, promptMaskedInput } from '../../lib/prompts';
import StackCreate from './create';
import StackDissolve from './dissolve';
import StackEdit from './edit';
import StackExport from './export';
import StackImport from './import';
import StackList from './list';
import StackRename from './rename';
import StackShow from './show';
import StackSuggest from './suggest';

const component = (name: string, ...parts: string[]) => ({
  name,
  catalogInstallId: parts.length ? `i-${name}` : null,
  applications: (parts.length ? parts.map((p) => `${name}-${p}`) : [name]).map(
    (app) => ({
      id: `id-${app}`,
      name: app,
      slug: `${app}-x1`,
      componentName: app,
      status: 'running',
    }),
  ),
});
const stack = (id: string, name: string, components: object[], more = {}) => ({
  id,
  name,
  slug: name.toLowerCase(),
  saved: true,
  projectId: 'p1',
  clusterId: 'c1',
  components,
  partial: false,
  sharedDependencies: [],
  notices: [],
  ...more,
});
const shared = (name: string, more = {}) => ({
  name,
  applicationId: null,
  applicationName: null,
  address: null,
  onCopy: 'share',
  unavailable: false,
  ...more,
});

const CDN = shared('cdn', { address: 'https://cdn.example.com' });
const HIDDEN = shared('mail', { unavailable: true });
const SHOP = stack(
  's1',
  'Shop',
  [component('front'), component('wiki', 'app', 'db')],
  {
    sharedDependencies: [CDN, HIDDEN],
    notices: [{ kind: 'undeclared-link', message: '"front" uses "pg".' }],
  },
);
const API = stack('app:id-api', 'api', [component('api')], { saved: false });
const MAILPIT = stack('app:id-mailpit', 'mailpit', [component('mailpit')], {
  saved: false,
});
const WEB_TEAM = { id: 'p1', name: 'Web team', slug: 'web-team' };
const TEAM_B = { id: 'p2', name: 'Team B', slug: 'team-b' };

let projects = [WEB_TEAM];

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
  try {
    await command.run();
  } catch (error) {
    failure = (error as Error).message;
  }
  return { out: lines.join('\n'), failure };
}

const wrote = () =>
  [api.post, api.put, api.patch, api.delete].flatMap((m) => m.mock.calls);

beforeEach(() => {
  jest.clearAllMocks();
  projects = [WEB_TEAM];
  api.get.mockImplementation(async (path: string) => {
    if (path === '/projects') return projects;
    if (path === '/projects/p1/stacks') return [SHOP, API];
    if (path === '/projects/p2/stacks') return [MAILPIT];
    if (path === '/projects/p1/stacks/s1') return SHOP;
    if (path === '/projects/p1/stacks/app%3Aid-api') return API;
    throw new Error(`unexpected GET ${path}`);
  });
  api.post.mockResolvedValue(SHOP);
  api.put.mockResolvedValue(SHOP);
  api.patch.mockResolvedValue({ ...SHOP, name: 'Web shop' });
  api.delete.mockResolvedValue(undefined);
});

describe('flui stack list', () => {
  it('lists saved stacks and what nobody grouped, told apart', async () => {
    const { out } = await run(StackList, []);
    expect(out).toMatch(/Shop\s+shop\s+yes\s+front, wiki/);
    expect(out).toMatch(/api\s+api\s+no\s+api/);
    expect(out).toContain('flui stack create');
  });

  it('marks a copy that holds the data of its original', async () => {
    const at = '2026-12-27T10:00:00Z';
    const held = (notAnonymized: boolean) => [
      { ...SHOP, copiedData: { from: 'Shop', at, notAnonymized } },
    ];
    api.get.mockImplementation(async (path: string) =>
      path === '/projects' ? projects : held(true),
    );
    expect((await run(StackList, [])).out).toContain(
      'real data of Shop, as it is there',
    );
    api.get.mockImplementation(async (path: string) =>
      path === '/projects' ? projects : held(false),
    );
    const { out } = await run(StackList, []);
    expect(out).toContain('real data of Shop');
    expect(out).not.toContain('as it is there');
  });

  it('answers what the API answered with --json', async () => {
    const { out } = await run(StackList, ['--project', 'web-team', '--json']);
    expect(JSON.parse(out)).toEqual([SHOP, API]);
  });

  it('asks which project when there are several, and takes one by name', async () => {
    projects = [WEB_TEAM, TEAM_B];
    expect((await run(StackList, [])).failure).toBe(
      'Say which project with --project: web-team, team-b',
    );
    expect((await run(StackList, ['--project', 'team b'])).out).toContain(
      'mailpit',
    );
  });
});

describe('flui stack show', () => {
  it('shows components, what is shared and what needs a look', async () => {
    const { out } = await run(StackShow, ['shop']);
    expect(out).toContain('front  front-x1  running');
    expect(out).toContain('wiki-db  wiki-db-x1  running');
    expect(out).toContain(
      'cdn  https://cdn.example.com  a copy uses the same one',
    );
    expect(out).toContain('mail  deleted, or not yours to open');
    const said = (deleted: boolean) =>
      stackLines({
        ...SHOP,
        sharedDependencies: [{ ...HIDDEN, deleted }],
      } as never).join('\n');
    expect(said(true)).toMatch(/mail\S* {2}deleted /);
    expect(said(false)).toMatch(/mail\S* {2}not yours to open /);
    expect(out).toContain('! "front" uses "pg".');
  });

  it('shows an application nobody grouped, and says where to look for an unknown name', async () => {
    expect((await run(StackShow, ['api'])).out).toContain('not saved');
    expect((await run(StackShow, ['nope'])).failure).toContain(
      'flui stack list',
    );
  });
});

describe('flui stack create', () => {
  it('sends the applications named, what the stack calls them and what it shares', async () => {
    projects = [WEB_TEAM, TEAM_B];
    await run(StackCreate, [
      ...['Shop 2', '--project', 'web-team'],
      ...['--app', 'api=backend', '--app', 'wiki'],
      ...['--shared', 'mail=team-b/mailpit'],
      ...['--shared-address', 'pay=https://pay.example.com/v1', '--ask', 'pay'],
    ]);
    expect(wrote()).toEqual([
      [
        '/projects/p1/stacks',
        {
          name: 'Shop 2',
          components: [
            { applicationId: 'id-api', name: 'backend' },
            { applicationId: 'id-wiki-app' },
          ],
          sharedDependencies: [
            { name: 'mail', applicationId: 'id-mailpit' },
            {
              name: 'pay',
              address: 'https://pay.example.com/v1',
              onCopy: 'ask',
            },
          ],
        },
      ],
    ]);
  });

  it.each([
    [['--app', 'nope'], 'No application "nope" in this project'],
    [['--app', 'api', '--shared', 'mail'], '--shared takes a name and a value'],
    [['--app', 'api', '--ask', 'mail'], 'shares nothing called that'],
  ])('creates nothing with %j', async (argv, message) => {
    const { failure } = await run(StackCreate, ['Shop', ...argv]);
    expect(failure).toContain(message);
    expect(wrote()).toEqual([]);
  });
});

describe('flui stack edit', () => {
  it('sends the whole list with the change in it, and leaves sharing alone', async () => {
    await run(StackEdit, ['shop', '--add', 'api', '--remove', 'wiki']);
    expect(wrote()).toEqual([
      [
        '/projects/p1/stacks/s1/components',
        {
          components: [
            { applicationId: 'id-front', name: 'front' },
            { applicationId: 'id-api' },
          ],
        },
      ],
    ]);
  });

  it('takes a shared dependency off, and never sends back one it was not shown', async () => {
    await run(StackEdit, ['shop', '--unshare', 'cdn', '--shared', 'api=api']);
    expect(api.put.mock.calls[0][1]).toMatchObject({
      components: [
        { applicationId: 'id-front', name: 'front' },
        { applicationId: 'id-wiki-app', name: 'wiki' },
      ],
      sharedDependencies: [{ name: 'api', applicationId: 'id-api' }],
    });
  });

  it('says so when the one taken off is still there', async () => {
    const { out } = await run(StackEdit, ['shop', '--unshare', 'mail']);
    expect(out).toContain('"mail" stays');
  });

  it.each([
    [['shop'], 'Say what to change'],
    [['shop', '--remove', 'nope'], 'is not a component of Shop'],
    [['shop', '--unshare', 'nope'], 'shares nothing called "nope"'],
    [['shop', '--remove', 'front', '--remove', 'wiki'], 'flui stack dissolve'],
    [['api', '--add', 'front'], 'not saved as a stack'],
  ])('changes nothing with %j', async (argv, message) => {
    expect((await run(StackEdit, argv)).failure).toContain(message);
    expect(wrote()).toEqual([]);
  });
});

describe('flui stack rename', () => {
  it('sends the new name', async () => {
    const { out } = await run(StackRename, ['shop', 'Web shop']);
    expect(wrote()).toEqual([['/projects/p1/stacks/s1', { name: 'Web shop' }]]);
    expect(out).toContain('Renamed to Web shop');
  });
});

describe('flui stack dissolve', () => {
  it('says that the applications stay, before and after', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(true);
    const { out } = await run(StackDissolve, ['shop']);
    const [question, byDefault] = jest.mocked(confirmPrompt).mock.calls[0];
    expect(question).toContain('Dissolve Shop (3 applications)?');
    expect(question).toContain('keep running, with their data');
    expect(byDefault).toBe(false);
    expect(wrote()).toEqual([['/projects/p1/stacks/s1']]);
    expect(out).toContain('keep running, with their data');
  });

  it('says first which repositories lose the files of its previews', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(false);
    const { get } = api;
    const before = get.getMockImplementation();
    get.mockImplementation(async (path: string) => {
      const found = await before(path);
      return path.endsWith('/stacks/s1')
        ? {
            ...found,
            previewFiles: [
              { applicationId: 'id-front', repository: 'acme/web' },
              { applicationId: 'id-back', repository: 'acme/web' },
            ],
          }
        : found;
    });
    const { out } = await run(StackDissolve, ['shop']);
    get.mockImplementation(before);
    expect(out).toContain('out of acme/web, or opens a pull request');
    expect(wrote()).toEqual([]);
  });

  it('changes nothing when the answer is no', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(false);
    expect((await run(StackDissolve, ['shop'])).out).toContain(
      'Nothing changed',
    );
    expect(wrote()).toEqual([]);
  });

  it('does not ask with --yes, and refuses an application nobody grouped', async () => {
    const { out } = await run(StackDissolve, ['shop', '--yes', '--json']);
    expect(JSON.parse(out)).toEqual({ dissolved: true, stackId: 's1' });
    expect(confirmPrompt).not.toHaveBeenCalled();
    api.delete.mockClear();
    expect((await run(StackDissolve, ['api', '--yes'])).failure).toContain(
      'not saved as a stack',
    );
    expect(wrote()).toEqual([]);
  });

  describe('with temporary instances', () => {
    const held = [
      { id: 'i1', name: 'shop-k3x9q2', state: 'ready' },
      { id: 'i2', name: 'shop-m4p8w1', state: 'preparing' },
    ];
    const refused = (instances: object[]) =>
      Object.assign(new Error('This stack has temporary instances.'), {
        statusCode: 409,
        details: { code: 'HAS_TEMPORARY_INSTANCES', instances },
      });

    it('lists them and removes nothing until told so, even with --yes', async () => {
      api.delete.mockRejectedValue(refused(held));
      const { out, failure } = await run(StackDissolve, ['shop', '--yes']);
      expect(out).toContain('shop-k3x9q2  ready');
      expect(out).toContain('shop-m4p8w1  preparing');
      expect(failure).toContain('--remove-instances');
      expect(wrote()).toEqual([['/projects/p1/stacks/s1']]);
    });

    it('names them to the API with --remove-instances', async () => {
      api.delete.mockRejectedValueOnce(refused(held));
      const { out } = await run(StackDissolve, [
        ...['shop', '--yes', '--remove-instances', '--json'],
      ]);
      expect(wrote()).toEqual([
        ['/projects/p1/stacks/s1'],
        ['/projects/p1/stacks/s1', { data: { removeInstances: ['i1', 'i2'] } }],
      ]);
      expect(JSON.parse(out).removingInstances).toEqual(held);
    });

    it('offers nothing for one whose removal was given up', async () => {
      api.delete.mockRejectedValue(
        refused([{ ...held[0], remains: [{ kind: 'volume', name: 'v' }] }]),
      );
      const { failure } = await run(StackDissolve, [
        ...['shop', '--yes', '--remove-instances'],
      ]);
      expect(failure).toBe('This stack has temporary instances.');
      expect(api.delete).toHaveBeenCalledTimes(1);
    });
  });
});

describe('flui stack suggest', () => {
  const found = {
    applicationId: 'id-api',
    components: [
      {
        applicationId: 'id-pg',
        name: 'pg',
        slug: 'pg-x1',
        projectId: 'p1',
        stackId: null,
        reasons: [
          {
            source: 'variable',
            variable: 'DATABASE_URL',
            fromApplicationId: 'id-api',
            toApplicationId: 'id-pg',
          },
        ],
      },
    ],
    sharedDependencies: [],
  };

  beforeEach(() => {
    const before = api.get.getMockImplementation();
    api.get.mockImplementation(async (path: string) =>
      path === '/projects/p1/stacks/suggestions?applicationId=id-api'
        ? found
        : before(path),
    );
  });

  it('says why each is proposed and how to group them, and groups nothing', async () => {
    const { out } = await run(StackSuggest, ['api']);
    expect(out).toContain('pg  pg-x1  variable DATABASE_URL');
    expect(out).toContain(
      'flui stack create <name> --project web-team --app api-x1 --app pg-x1',
    );
    expect(wrote()).toEqual([]);
  });

  it('answers what the API answered with --json', async () => {
    const { out } = await run(StackSuggest, ['api', '--json']);
    expect(JSON.parse(out)).toEqual(found);
  });
});

describe('a stack file on the command line', () => {
  const FILE = 'kind: Stack\n';
  const exported = { fileName: 'shop.stack.yaml', manifest: FILE, notes: [] };
  const planned = (more = {}) => ({
    name: 'Shop',
    stackId: null,
    planOnly: true,
    ok: true,
    components: [
      {
        name: 'api',
        source: 'acme/shop, flui.yaml on branch main',
        action: 'create',
        message: null,
        missingVariables: ['STRIPE_KEY'],
      },
    ],
    sharedDependencies: [],
    notes: [],
    ...more,
  });
  let dir: string;
  const at = (name: string) => join(dir, name);
  const tty = process.stdin.isTTY;

  beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), 'stack-'));
    fs.writeFileSync(at('shop.yaml'), FILE);
    const read = api.get.getMockImplementation();
    api.get.mockImplementation(async (path: string) =>
      path === '/projects/p1/stacks/s1/export' ? exported : read(path),
    );
    api.post.mockImplementation(async (_path, body) =>
      planned({ planOnly: body.planOnly === true }),
    );
  });
  afterEach(() => {
    process.stdin.isTTY = tty;
    fs.rmSync(dir, { recursive: true });
  });
  const sent = () => api.post.mock.calls.map(([, body]) => body);

  it('is written once, and replaced only when asked', async () => {
    const path = at('out.yaml');
    expect(
      (await run(StackExport, ['shop', '-o', path])).failure,
    ).toBeUndefined();
    expect(fs.readFileSync(path, 'utf8')).toBe(FILE);
    const again = await run(StackExport, ['shop', '-o', path]);
    expect(again.failure).toContain('--force');
    expect((await run(StackExport, ['shop', '-o', '-'])).out).toBe(
      'kind: Stack',
    );
  });

  it('is only planned with --plan', async () => {
    const { out, failure } = await run(StackImport, [
      at('shop.yaml'),
      '--plan',
    ]);
    expect(failure).toBeUndefined();
    expect(out).toContain('Waits for a value: STRIPE_KEY');
    expect(sent().map((b) => b.planOnly)).toEqual([true]);
    expect(confirmPrompt).not.toHaveBeenCalled();
  });

  it('is imported after the plan is seen and accepted, with the values asked for', async () => {
    process.stdin.isTTY = true;
    (promptMaskedInput as jest.Mock).mockResolvedValue('sk-1');
    (confirmPrompt as jest.Mock).mockResolvedValue(true);
    const { out } = await run(StackImport, [at('shop.yaml')]);
    expect(sent().map((b) => b.planOnly)).toEqual([true, true, undefined]);
    expect(sent()[2].values).toEqual({ api: { STRIPE_KEY: 'sk-1' } });
    expect(out).not.toContain('sk-1');
  });

  it('changes nothing when the plan is not accepted', async () => {
    (confirmPrompt as jest.Mock).mockResolvedValue(false);
    const { out } = await run(StackImport, [at('shop.yaml')]);
    expect(out).toContain('Nothing changed.');
    expect(sent().every((b) => b.planOnly)).toBe(true);
  });

  it('fails the command when something is blocked or failed', async () => {
    api.post.mockResolvedValue(planned({ ok: false }));
    const { failure } = await run(StackImport, [at('shop.yaml'), '--plan']);
    expect(failure).toBe('EEXIT: 1');
    expect(confirmPrompt).not.toHaveBeenCalled();
  });

  it('takes values from a file and from --set, and repeats none in an error', async () => {
    fs.writeFileSync(at('v.yaml'), 'api:\n  STRIPE_KEY: "sk-2"\n  MODE: "a"\n');
    await run(StackImport, [
      at('shop.yaml'),
      '--yes',
      '--values',
      at('v.yaml'),
      '--set',
      'api.MODE=b=c',
    ]);
    expect(sent()).toHaveLength(1);
    expect(sent()[0].values).toEqual({
      api: { STRIPE_KEY: 'sk-2', MODE: 'b=c' },
    });
    const wrong = await run(StackImport, [
      at('shop.yaml'),
      '--yes',
      '--set',
      'MODE=hunter2',
    ]);
    expect(wrong.failure).toContain('component.VARIABLE=value');
    expect(wrong.failure).not.toContain('hunter2');
  });
});
