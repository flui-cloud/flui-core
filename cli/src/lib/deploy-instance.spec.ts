jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('ora', () => ({ __esModule: true, default: jest.fn() }));
const git = jest.fn();
jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'),
  execFileSync: () => git(),
}));

import { deployToInstance } from './deploy-instance';

const AT = '/projects/p1/stack-instances/i1';
const instance = {
  id: 'i1',
  name: 'shop-k3x9q2',
  code: 'k3x9q2',
  state: 'ready',
  lastError: null,
  addresses: [],
  originKey: null,
  versions: [],
  expiresAt: '2027-01-04T00:00:00.000Z',
  latestExpiry: null,
  remains: [],
  components: [
    { applicationId: 'a1', name: 'api', status: 'running' },
    { applicationId: 'a2', name: 'web', status: 'running' },
  ],
};
const api = {
  get: jest.fn(async (path: string) => {
    if (path === '/projects')
      return [{ id: 'p1', name: 'Web team', slug: 'web-team' }];
    if (path === '/projects/p1/stacks')
      return [{ id: 's1', name: 'Shop', slug: 'shop', saved: true }];
    return path === AT ? instance : [instance];
  }),
  patch: jest.fn(async () => instance),
};
const deploy = async (flags = {}, name = 'api') => {
  const lines: string[] = [];
  const ok = await deployToInstance(
    api as never,
    { instance: 'k3x9q2', ...flags },
    { name, directory: '/repo' },
    (line) => lines.push(line),
  );
  return { ok, out: lines.join('\n') };
};

beforeEach(() => {
  jest.clearAllMocks();
  git.mockReturnValue(Buffer.from('4f1c2e9\n'));
});

describe('flui deploy --instance', () => {
  it('brings the component to the commit checked out, and says flui.yaml is not applied', async () => {
    const { ok, out } = await deploy();
    expect(api.patch).toHaveBeenCalledWith(AT, {
      versions: [{ component: 'api', from: 'commit', ref: '4f1c2e9' }],
    });
    expect(out).toContain('What flui.yaml says now is not applied');
    expect(ok).toBe(true);
  });

  it.each([
    [{ branch: 'checkout' }, { from: 'branch', ref: 'checkout' }],
    [{ image: 'sha256:abc' }, { from: 'artifact', ref: 'sha256:abc' }],
  ])('takes %j instead', async (flags, version) => {
    await deploy({ ...flags, component: 'web' });
    expect(api.patch).toHaveBeenCalledWith(AT, {
      versions: [{ component: 'web', ...version }],
    });
    expect(git).not.toHaveBeenCalled();
  });

  it('refuses what only a permanent application takes, before asking anything', async () => {
    await expect(
      deploy({ env: ['A=b'], cluster: 'prod', secret: [] }),
    ).rejects.toThrow('--cluster, --env cannot be used with --instance');
    expect(api.get).not.toHaveBeenCalled();
  });

  it('refuses --allow-master, which an instance takes from what it copies', async () => {
    await expect(deploy({ 'allow-master': true })).rejects.toThrow(
      '--allow-master cannot be used with --instance',
    );
  });

  it('asks which component this is when the name says nothing', async () => {
    await expect(deploy({}, 'backend')).rejects.toThrow(
      'Say which one this is with --component: api, web',
    );
    expect(api.patch).not.toHaveBeenCalled();
  });
});
