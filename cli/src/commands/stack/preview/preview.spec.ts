jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('../../../lib/config-storage', () => ({
  ConfigStorage: jest.fn().mockImplementation(() => ({
    getApiUrlOrThrow: () => 'https://api.example.test/api/v1',
    getApiKeyOrThrow: () => 'key',
  })),
}));
jest.mock('../../../lib/context-banner', () => ({
  printContextBanner: jest.fn(),
}));
jest.mock('../../../lib/prompts', () => ({ confirmPrompt: jest.fn() }));
jest.mock('../../../lib/resolve-cluster', () => ({
  resolveClusterRef: async () => ({ id: 'c2', name: 'eu-2' }),
}));
const api = {
  get: jest.fn(),
  post: jest.fn(),
  put: jest.fn(),
  delete: jest.fn(),
};
jest.mock('../../../lib/api-client', () => ({
  ApiClient: jest.fn().mockImplementation(() => api),
}));

import { confirmPrompt } from '../../../lib/prompts';
import AllowForks from './forks/allow';
import PlanForks from './forks/plan';
import StopForks from './forks/stop';
import Plan from './plan';
import Request from './request';
import SetPreviews from './set';
import Show from './show';

const AT = '/projects/p1/stacks/s1/previews';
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
const settings = {
  create: true,
  update: true,
  remove: false,
  recreate: false,
  comment: false,
  hours: 24,
  clusterId: 'c1',
  actsAs: 'u1',
};
const now = {
  ...settings,
  forks: null as { clusterId: string; by: string; at: string } | null,
  problem: 'GitHub no longer answers for acme/web.',
  components: [
    {
      applicationId: 'a1',
      component: 'api',
      workflow: 'installed',
      repository: 'acme/shop',
      reason: null,
    },
  ],
  pullRequests: [
    {
      repository: 'acme/shop',
      number: 42,
      fork: true,
      commit: '4f1c2e9aa',
      state: 'stopped',
      note: 'The build failed.',
      instanceId: 'i1',
    },
  ],
};
const plan = {
  ...settings,
  adds: [
    {
      component: 'api',
      repository: 'acme/shop',
      branch: 'main',
      path: '.github/workflows/preview-flui-api.yml',
      secrets: ['FLUI_PREVIEW_KEY'],
      workflowYaml: 'name: preview\n',
    },
  ],
  takesAway: [],
  blocked: [] as { code: string; message: string }[],
  copiedAsIs: [{ component: 'api', variable: 'LOG_LEVEL' }],
  toConfirm: [
    {
      component: 'api',
      field: 'environment',
      variable: 'PARTNER_URL',
      required: false,
    },
  ],
  needed: [],
  notes: ['Whoever can open a pull request can read them.'],
  noted: [
    {
      code: 'values_readable',
      message: 'Whoever can open a pull request can read them.',
    },
  ],
};

const forkPlan = {
  clusterId: 'c2',
  clusterName: 'eu-2',
  adds: [
    {
      ...plan.adds[0],
      path: '.github/workflows/preview-flui-api.forks.yml',
      workflowYaml: 'name: forks\n',
    },
  ],
  blocked: [] as { code: string; message: string }[],
  protects: ['Their instances get no value of the stack.'],
  needs: ['Turn it on in GitHub.'],
  doesNotProtect: ['Whoever gets out reaches the servers of eu-2.'],
  found: ['1 other application runs there: blog.'],
};

let out: string[];
let plannedForks: typeof forkPlan;
let planned: typeof plan;
const said = () => out.join('\n');

beforeEach(() => {
  jest.clearAllMocks();
  out = [];
  planned = plan;
  plannedForks = forkPlan;
  for (const command of [
    AllowForks,
    Plan,
    PlanForks,
    Request,
    SetPreviews,
    Show,
    StopForks,
  ]) {
    jest
      .spyOn(command.prototype, 'log')
      .mockImplementation((line = '') => void out.push(line));
  }
  api.get.mockImplementation(async (path: string) => {
    if (path === AT) return now;
    if (path.endsWith('/stacks')) return [SHOP];
    return [{ id: 'p1', name: 'Web', slug: 'web' }];
  });
  api.post.mockImplementation(async (path: string) => {
    if (path.endsWith('/forks/plan')) return plannedForks;
    if (path.endsWith('/plan')) return planned;
    return { ...now.pullRequests[0], note: null };
  });
  api.put.mockResolvedValue({
    ...now,
    changed: [
      { component: 'api', pullRequestUrl: 'https://example.test/7', left: [] },
    ],
    notes: ['The instances there are stay.'],
    noted: [{ code: 'left_behind', message: 'The instances there are stay.' }],
  });
});

const FORKS_ON = {
  ...now,
  forks: { clusterId: 'c2', by: 'u1', at: '2026-12-27T00:00:00Z' },
  changed: [{ component: 'api', pullRequestUrl: null, left: [] }],
};
const KEPT = {
  create: true,
  update: true,
  remove: false,
  recreate: false,
  comment: false,
  hours: 24,
  clusterId: 'c1',
};
const TIME = { timeoutMs: expect.any(Number) };

describe('flui stack preview', () => {
  it('shows the settings, what stands in the way and each pull request', async () => {
    await Show.run(['shop']);
    expect(said()).toContain('on   Make an instance when');
    expect(said()).toContain('off  Remove it when');
    expect(said()).toContain('no longer answers for acme/web');
    expect(said()).toContain(
      'acme/shop#42 (from a fork)  stopped  4f1c2e9  instance i1',
    );
    expect(said()).toContain('The build failed.');
  });

  it('sends again what was set before, with only what was said changed', async () => {
    await SetPreviews.run(['shop', '--comment', '--no-create', '--yes']);
    expect(api.put).toHaveBeenCalledWith(
      AT,
      { ...KEPT, comment: true, create: false },
      TIME,
    );
  });

  it('sends what becomes of the data when a history is rewritten, once somebody chose', async () => {
    const chosen = () =>
      (api.put.mock.calls.at(-1)[1] as { onForcePush?: string }).onForcePush;
    await SetPreviews.run('shop --create --yes'.split(' '));
    expect(chosen()).toBeUndefined();
    await SetPreviews.run('shop --on-force-push recreate --yes'.split(' '));
    expect(chosen()).toBe('recreate');
  });

  it('switches everything off, and goes back to the usual life and cluster', async () => {
    await SetPreviews.run(
      'shop --off --reset for --reset cluster --take-away api --yes'.split(' '),
    );
    expect(api.put).toHaveBeenCalledWith(
      AT,
      {
        create: false,
        update: false,
        remove: false,
        recreate: false,
        comment: false,
        takeAway: ['api'],
      },
      TIME,
    );
  });

  it('shows the plan and saves nothing without a yes', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(false);
    await SetPreviews.run(
      'shop --set-up api --via pull-request --for 3d --cluster eu-2'.split(' '),
    );
    expect(api.post).toHaveBeenCalledWith(
      `${AT}/plan`,
      {
        ...KEPT,
        hours: 72,
        clusterId: 'c2',
        setUp: ['api'],
        delivery: 'pull-request',
      },
      TIME,
    );
    expect(said()).toContain('.github/workflows/preview-flui-api.yml on main');
    expect(said()).toContain('FLUI_PREVIEW_KEY');
    expect(said()).toContain('api.LOG_LEVEL');
    expect(said()).toContain('api.PARTNER_URL');
    expect(api.put).not.toHaveBeenCalled();
  });

  it('sends what a person agreed to remove, and nothing of it with --yes', async () => {
    const plan = await api.post(`${AT}/plan`);
    const gone = { repository: 'acme/shop', number: 7 };
    const removesNow = [{ ...gone, instanceId: null, name: null }];
    const sent = () =>
      (api.put.mock.calls.at(-1)[1] as { removes?: unknown }).removes;
    jest.mocked(confirmPrompt).mockResolvedValue(true);
    for (const [now, expected] of [
      [removesNow, [gone]],
      [[], []],
      [null, undefined],
    ]) {
      api.post.mockResolvedValue({ ...plan, removesNow: now });
      await SetPreviews.run(['shop', '--remove']);
      expect(sent()).toEqual(expected);
    }
    api.post.mockResolvedValue({ ...plan, removesNow });
    await SetPreviews.run(['shop', '--remove', '--yes']);
    expect(sent()).toBeUndefined();
  });

  it('says which instances go, and which are backed up first', async () => {
    const shown = await api.post(`${AT}/plan`);
    const of = (number: number, more: object) => ({
      repository: 'acme/shop',
      number,
      instanceId: null as string | null,
      name: null as string | null,
      ...more,
    });
    const removesNow = [
      of(7, { name: 'Shop (k3x9q2)', backedUp: true }),
      of(8, { backedUp: false, notBackedUpBecause: 'It never got ready.' }),
      of(9, { backedUp: false, notBackedUpBecause: null }),
      of(10, {}),
      of(11, { backedUp: null, notBackedUpBecause: null }),
    ];
    api.post.mockResolvedValue({ ...shown, removesNow });
    jest.mocked(confirmPrompt).mockResolvedValue(false);
    await SetPreviews.run(['shop', '--remove', '--last-backup']);
    expect(said()).toContain('acme/shop#7  Shop (k3x9q2)  backed up first');
    expect(said()).toContain('#8  not backed up: It never got ready.');
    expect(said()).toMatch(/#9  not backed up$/m);
    expect(said()).toMatch(/#10$/m);
    expect(said()).toMatch(/#11$/m);
  });

  it('saves after a yes, and gives the pull request to merge', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(true);
    await SetPreviews.run(['shop', '--set-up', 'api']);
    expect(api.put).toHaveBeenCalledTimes(1);
    expect(said()).toContain('merges https://example.test/7');
    expect(said()).toContain('The instances there are stay.');
  });

  it('fails and saves nothing when it would be refused', async () => {
    planned = {
      ...plan,
      blocked: [{ code: 'X', message: 'The servers are not separated.' }],
    };
    await expect(
      SetPreviews.run(['shop', '--create', '--yes']),
    ).rejects.toMatchObject({ oclif: { exit: 1 } });
    expect(said()).toContain('The servers are not separated.');
    expect(api.put).not.toHaveBeenCalled();
    await expect(Plan.run(['shop', '--create'])).rejects.toMatchObject({
      oclif: { exit: 1 },
    });
  });

  it('says each note once in plan, and its code only with -o json', async () => {
    await Plan.run(['shop', '--create']);
    expect(said().split(plan.notes[0])).toHaveLength(2);
    expect(said()).not.toContain('values_readable');
    out = [];
    await Plan.run(['shop', '--create', '-o', 'json']);
    expect(JSON.parse(said()).noted).toEqual(plan.noted);
  });

  it('shows the whole file in plan, and saves nothing', async () => {
    await Plan.run(['shop', '--set-up', 'api']);
    expect(said()).toContain('| name: preview');
    expect(api.put).not.toHaveBeenCalled();
  });

  it.each([
    [['shop', '-o', 'json', '--create'], /add --yes/],
    [['shop', '--yes'], /Say what to change/],
    [['shop', '--for', '1d', '--reset', 'for', '--yes'], /not both/],
    [['shop', '--remove-after', '1d', '--yes'], /Add --remove/],
    [['shop', '--remove', '--remove-after', '00x', '--yes'], /hours or days/],
  ])('refuses %j', async (argv, why) => {
    await expect(SetPreviews.run(argv)).rejects.toThrow(why);
    expect(api.put).not.toHaveBeenCalled();
  });

  it('waits before it removes, and goes back to removing at once', async () => {
    const waiting = { ...now, remove: true, removeAfterHours: 24 };
    const asked = () => api.put.mock.calls.at(-1)[1];
    await SetPreviews.run('shop --remove --remove-after 3d --yes'.split(' '));
    expect(asked()).toEqual({ ...KEPT, remove: true, removeAfterHours: 72 });
    api.get.mockImplementation(async (path: string) => {
      if (path === AT) return waiting;
      return path.endsWith('/stacks') ? [SHOP] : [{ id: 'p1', name: 'Web' }];
    });
    await SetPreviews.run('shop --comment --yes'.split(' '));
    expect(asked()).toMatchObject({ comment: true, removeAfterHours: 24 });
    for (const how of ['--reset remove-after', '--remove-after 0']) {
      await SetPreviews.run(`shop ${how} --yes`.split(' '));
      expect(asked()).toEqual({ ...KEPT, remove: true, removeAfterHours: 0 });
    }
    await SetPreviews.run('shop --no-remove --yes'.split(' '));
    expect(asked()).toEqual(KEPT);
  });

  it('backs up before Flui removes one, only as somebody says', async () => {
    const asked = () => api.put.mock.calls.at(-1)[1];
    await SetPreviews.run('shop --remove --last-backup --yes'.split(' '));
    expect(asked()).toEqual({
      ...KEPT,
      remove: true,
      removeAfterHours: 0,
      lastBackup: true,
    });
    await SetPreviews.run('shop --comment --yes'.split(' '));
    expect(asked()).not.toHaveProperty('lastBackup');
    await SetPreviews.run('shop --no-last-backup --yes'.split(' '));
    expect(asked()).toMatchObject({ lastBackup: false });
    await expect(
      SetPreviews.run('shop --off --last-backup --yes'.split(' ')),
    ).rejects.toThrow(/Turn one of the switches on/);
    api.get.mockImplementation(async (path: string) => {
      if (path === AT) return { ...now, lastBackup: true };
      return path.endsWith('/stacks') ? [SHOP] : [{ id: 'p1', name: 'Web' }];
    });
    await Show.run(['shop']);
    expect(said()).toContain('are backed up before Flui removes it by itself');
  });

  it('says when the instance of a closed one goes away', async () => {
    const goesAwayAt = '2030-01-02T10:00:00.000Z';
    api.get.mockImplementation(async (path: string) => {
      if (path === AT) {
        return {
          ...now,
          remove: true,
          removeAfterHours: 24,
          pullRequests: [
            { ...now.pullRequests[0], state: 'closed', note: null, goesAwayAt },
          ],
        };
      }
      return path.endsWith('/stacks') ? [SHOP] : [{ id: 'p1', name: 'Web' }];
    });
    await Show.run(['shop']);
    expect(said()).toContain(
      'on   Remove it 24 hours after the pull request is closed',
    );
    expect(said()).toContain(
      `closed, goes away ${new Date(goesAwayAt).toLocaleString()}`,
    );
  });

  it('prints only the answer with -o json', async () => {
    await SetPreviews.run(['shop', '--create', '--yes', '-o', 'json']);
    expect(JSON.parse(said())).toMatchObject({
      changed: [{ component: 'api' }],
      noted: [{ code: 'left_behind' }],
    });
    expect(api.post).not.toHaveBeenCalled();
  });

  it('asks for one pull request', async () => {
    await Request.run(['shop', '42', '--repository', 'acme/shop']);
    expect(api.post).toHaveBeenCalledWith(
      `${AT}/pull-requests`,
      { number: 42, repository: 'acme/shop' },
      TIME,
    );
    expect(said()).toContain('flui stack preview show shop --project web');
  });

  it('says whether pull requests from forks run, and where', async () => {
    await Show.run(['shop']);
    expect(said()).toContain('Pull requests from forks are refused');
    api.get.mockImplementation(async (path: string) => {
      if (path === AT) return FORKS_ON;
      return path.endsWith('/stacks') ? [SHOP] : [{ id: 'p1', name: 'Web' }];
    });
    await Show.run(['shop']);
    expect(said()).toContain('Pull requests from forks run on cluster eu-2');
  });

  it('says what is not protected before it allows forks, and saves only after a yes', async () => {
    jest.mocked(confirmPrompt).mockResolvedValue(false);
    await AllowForks.run('shop --cluster eu-2 --via pull-request'.split(' '));
    const asked = { clusterId: 'c2', delivery: 'pull-request' };
    expect(api.post).toHaveBeenCalledWith(`${AT}/forks/plan`, asked, TIME);
    expect(said()).toContain('reaches the servers of eu-2');
    expect(said()).toContain('1 other application runs there: blog');
    expect(said()).toContain('preview-flui-api.forks.yml on main');
    expect(api.put).not.toHaveBeenCalled();

    jest.mocked(confirmPrompt).mockResolvedValue(true);
    api.put.mockResolvedValue(FORKS_ON);
    await AllowForks.run('shop --cluster eu-2 --via pull-request'.split(' '));
    expect(api.put).toHaveBeenCalledWith(`${AT}/forks`, asked, TIME);
    expect(said()).toContain('api  done');
  });

  it('does not allow forks where it would be refused, whatever was answered', async () => {
    plannedForks = {
      ...forkPlan,
      blocked: [{ code: 'X', message: 'Flui runs on eu-2.' }],
    };
    await expect(
      AllowForks.run('shop --cluster eu-2 --yes'.split(' ')),
    ).rejects.toThrow('EEXIT');
    expect(said()).toContain('Flui runs on eu-2.');
    expect(api.put).not.toHaveBeenCalled();
    await expect(
      AllowForks.run('shop --cluster eu-2 -o json'.split(' ')),
    ).rejects.toThrow('--yes');
  });

  it('never picks the cluster for forks by itself', async () => {
    await expect(AllowForks.run(['shop'])).rejects.toThrow('cluster');
    await expect(PlanForks.run(['shop'])).rejects.toThrow('cluster');
  });

  it('shows the whole file for forks in plan', async () => {
    await PlanForks.run('shop --cluster eu-2'.split(' '));
    expect(said()).toContain('| name: forks');
    expect(api.put).not.toHaveBeenCalled();
  });

  it('stops forks without asking', async () => {
    api.delete.mockResolvedValue({ ...FORKS_ON, forks: null });
    await StopForks.run('shop --via pull-request'.split(' '));
    expect(api.delete).toHaveBeenCalledWith(
      `${AT}/forks?delivery=pull-request`,
      { timeout: expect.any(Number) },
    );
    expect(said()).toContain('Pull requests from forks are refused');
  });

  it('says when this Flui is too old for it', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === AT) {
        throw Object.assign(new Error(`Cannot GET /api/v1${AT}`), {
          statusCode: 404,
        });
      }
      if (path.endsWith('/stacks')) return [SHOP];
      return [{ id: 'p1', name: 'Web', slug: 'web' }];
    });
    await expect(Show.run(['shop'])).rejects.toThrow(/Update it to use them/);
  });
});
