jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('ora', () => ({
  __esModule: true,
  default: () => ({ start: () => ({ stop: jest.fn(), fail: jest.fn() }) }),
}));
jest.mock('../../lib/resolve-cluster', () => ({
  resolveClusterRef: async () => ({ id: 'c1', name: 'prod' }),
}));
jest.mock('../../lib/repo-link/linked-env', () => ({
  envFlag: jest.requireActual('@oclif/core').Flags.string(),
  useLinkedEnvironment: async () => ({}),
}));
const groups: object[] = [];
const listInstanceApps = jest.fn();
jest.mock('../../lib/services/cli-app.service', () => ({
  CliAppService: {
    create: async () => ({
      listAppGroups: async () => groups,
      listInstanceApps: () => listInstanceApps(),
    }),
  },
}));

import AppList from './list';

const part = (name: string, more = {}) => ({
  name,
  slug: `${name}-x1`,
  status: 'running',
  ...more,
});
const wiki = {
  id: 'i1',
  type: 'composed',
  name: 'Wiki',
  slug: 'wiki',
  status: 'running',
  componentCount: 1,
  components: [part('wiki-app')],
};
const shop = {
  ...wiki,
  id: 's1',
  stackId: 's1',
  name: 'Shop',
  slug: 'shop',
  components: [part('web', { componentName: 'front' })],
};

async function run(argv: string[]) {
  const lines: string[] = [];
  const log = jest.spyOn(console, 'log').mockImplementation((line) => {
    lines.push(String(line ?? ''));
  });
  await new AppList(argv, {
    bin: 'flui',
    runHook: async () => ({ successes: [], failures: [] }),
  } as any).run();
  log.mockRestore();
  return lines.join('\n');
}

describe('flui app list with saved stacks', () => {
  it('calls a stack a stack and counts it apart', async () => {
    groups.splice(0, groups.length, shop, wiki);
    const out = await run(['--expanded']);
    expect(out).toMatch(/Shop \(1\).* stack /);
    expect(out).toMatch(/Wiki \(1\).* composed /);
    expect(out).toContain('1 app, 1 stack (2 components)');
  });

  it('names a component as the other commands take it, so a copy never reads like its original', async () => {
    const copy = {
      ...shop,
      id: 's2',
      stackId: 's2',
      name: 'Shop copy',
      slug: 'shop-copy',
      components: [part('front-ugm4lu', { componentName: 'front' })],
    };
    groups.splice(0, groups.length, shop, copy);
    const out = await run(['--expanded']);
    expect(out).toContain('└ web');
    expect(out).toContain('└ front-ugm4lu');
    expect(out).not.toMatch(/└ front\s/);
  });

  it('reads as before when there is none', async () => {
    groups.splice(0, groups.length, wiki);
    const out = await run([]);
    expect(out).toContain('1 app (1 components)');
    expect(out).not.toContain('stack');
  });
});

describe('flui app list and temporary instances', () => {
  const temporary = part('front', {
    id: 'a9',
    slug: 'front-k3x9q2',
    stackInstanceId: 'i1',
  });
  beforeEach(() => {
    listInstanceApps.mockReset().mockResolvedValue([temporary]);
    groups.splice(0, groups.length, wiki);
  });

  it('leaves them out, and does not even ask for them', async () => {
    expect(await run([])).not.toContain('front-k3x9q2');
    expect(listInstanceApps).not.toHaveBeenCalled();
  });

  it('shows them apart with --instances, and marks them in JSON', async () => {
    const out = await run(['--instances']);
    expect(out).toContain('In temporary instances');
    expect(out).toContain('front-k3x9q2');
    expect(out).toContain('1 app (1 components), 1 in temporary instances');
    const json = JSON.parse(await run(['--instances', '--output', 'json']));
    expect(json).toMatchObject([
      { id: 'i1' },
      { id: 'a9', stackInstanceId: 'i1', slug: 'front-k3x9q2' },
    ]);
  });
});
