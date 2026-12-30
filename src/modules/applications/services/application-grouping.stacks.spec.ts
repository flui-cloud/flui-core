jest.mock('@kubernetes/client-node', () => ({}));

import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { ApplicationGroupingService } from './application-grouping.service';

const DAY = new Date('2026-01-01');

const app = (id: string, more: object = {}) => ({
  id,
  name: id,
  slug: id,
  status: 'running',
  category: 'user',
  clusterId: 'c1',
  replicas: 1,
  createdAt: DAY,
  updatedAt: DAY,
  stackInstanceId: null as string | null,
  ...more,
});
const WIKI = {
  id: 'wiki',
  slug: 'wiki',
  displayName: 'Wiki',
  clusterId: 'c1',
  createdAt: DAY,
  updatedAt: DAY,
};
const SHOP = {
  id: 's1',
  name: 'Shop',
  slug: 'shop',
  clusterId: 'c1',
  createdAt: DAY,
  updatedAt: DAY,
};
const ofWiki = { metadata: { catalogInstallId: 'wiki' } };
const inShop = (name: string) => ({ stackId: 's1', componentName: name });

function listing(
  apps: Array<ReturnType<typeof app>>,
  opts: {
    stacks?: object[];
    guest?: boolean;
    readable?: string[];
    without?: boolean;
    install?: object;
  } = {},
) {
  const stacks = new MemoryRepository(opts.stacks ?? [SHOP]);
  const find = jest.spyOn(stacks, 'find');
  const dto = (a: { id: string }) => ({ ...a, url: `https://${a.id}.test` });
  const service = new ApplicationGroupingService(
    {
      findByClusterId: async (
        _id: string,
        only: { permanent?: boolean } = {},
      ) => apps.filter((a) => !only.permanent || !a.stackInstanceId),
      toResponseDtosWithUrls: async (list: Array<{ id: string }>) =>
        list.map(dto),
      toResponseDto: dto,
    } as never,
    new MemoryRepository([{ ...WIKI, ...opts.install }]) as never,
    {
      filterReadable: async (_u: unknown, list: Array<{ id: string }>) =>
        list.filter((a) => opts.readable?.includes(a.id) ?? true),
      summarise: async () => new Map(),
      isSandboxGuest: async () => opts.guest ?? false,
    } as never,
    opts.without ? undefined : (stacks as never),
  );
  return {
    find,
    groups: (show: { stacks?: boolean } = { stacks: true }) =>
      service.listGroupedByCluster('c1', { userId: 'u' } as never, show),
  };
}

const shape = (
  groups: Array<{ id: string; components: Array<{ id: string }> }>,
) => groups.map((g) => [g.id, g.components.map((c) => c.id)]);

const UNGROUPED = [app('web'), app('wiki-app', ofWiki), app('wiki-db', ofWiki)];

describe('the grouped list and saved stacks', () => {
  it('is what it was before stacks, and asks for none, when no application is in one', async () => {
    const now = listing(UNGROUPED);
    const groups = await now.groups();
    expect(groups).toEqual(
      await listing(UNGROUPED, { without: true }).groups(),
    );
    expect(shape(groups)).toEqual([
      ['wiki', ['wiki-app', 'wiki-db']],
      ['web', ['web']],
    ]);
    expect(now.find).not.toHaveBeenCalled();
    for (const group of groups) {
      expect(Object.keys(group)).not.toContain('stackId');
    }
  });

  it('leaves out what was made for a temporary instance', async () => {
    const copy = app('copy', { stackInstanceId: 'i1', componentName: 'web' });
    const { groups } = listing([...UNGROUPED, copy]);
    expect(await groups()).toEqual(await listing(UNGROUPED).groups());
  });

  it('answers who does not ask for stacks as if there were none', async () => {
    const grouped = UNGROUPED.map((a) => ({ ...a, ...inShop(a.id) }));
    const now = listing(grouped);
    const answer = await now.groups({});
    expect(answer).toEqual(
      await listing(grouped, { without: true }).groups({}),
    );
    expect(shape(answer)).toEqual([
      ['wiki', ['wiki-app', 'wiki-db']],
      ['web', ['web']],
    ]);
    expect(now.find).not.toHaveBeenCalled();
  });

  it('shows a saved stack as one group, installs and applications together', async () => {
    const [group, ...rest] = await listing([
      app('web', { ...inShop('front'), exposure: 'public', status: 'failed' }),
      app('wiki-app', { ...ofWiki, ...inShop('wiki-app') }),
      app('other'),
    ]).groups();
    expect(group).toMatchObject({
      id: 's1',
      type: 'composed',
      name: 'Shop',
      stackId: 's1',
      status: 'failed',
      primaryComponentId: 'web',
      url: 'https://web.test',
      componentCount: 2,
      replicas: 2,
    });
    expect(group.catalogInstallId).toBeUndefined();
    expect(
      group.components.map((c) => [
        c.componentName,
        c.composedAppName,
        c.isPrimary,
      ]),
    ).toEqual([
      ['front', 'Shop', true],
      ['wiki-app', 'Shop', false],
    ]);
    expect(shape(rest)).toEqual([['other', ['other']]]);
  });

  it('names the catalog installs a saved stack holds, with their address', async () => {
    const parts = [
      app('web', inShop('front')),
      app('wiki-app', {
        ...ofWiki,
        ...inShop('wiki-app'),
        endpointStatus: 'IN_SYNC',
      }),
      app('wiki-db', { ...ofWiki, ...inShop('wiki-db') }),
    ];
    const installs = async (more: object, show = { stacks: true }) =>
      (await listing(parts, { install: more }).groups(show)).map(
        (g) => g.installs,
      );
    const fqdn = { resolvedFqdn: 'wiki-app.example.test' };
    expect(await installs(fqdn)).toEqual([
      [{ id: 'wiki', name: 'Wiki', url: 'https://wiki-app.example.test' }],
    ]);
    expect(await installs({})).toEqual([[{ id: 'wiki', name: 'Wiki' }]]);
    expect(await installs(fqdn, { stacks: false })).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('counts only the components the caller may read', async () => {
    const groups = await listing(
      [app('web', inShop('web')), app('api', inShop('api'))],
      { readable: ['web'] },
    ).groups();
    expect(shape(groups)).toEqual([['s1', ['web']]]);
  });

  it.each([
    ['was dissolved', { ...SHOP, deletedAt: DAY }],
    ['is on another cluster', { ...SHOP, clusterId: 'c2' }],
  ])('goes back to installs when the stack %s', async (_what, stack) => {
    const groups = await listing(
      UNGROUPED.map((a) => ({ ...a, ...inShop(a.id) })),
      { stacks: [stack] },
    ).groups();
    expect(shape(groups)).toEqual([
      ['wiki', ['wiki-app', 'wiki-db']],
      ['web', ['web']],
    ]);
  });

  it('stays by install for a sandbox guest', async () => {
    const grouped = UNGROUPED.map((a) => ({ ...a, ...inShop(a.id) }));
    const guest = listing(grouped, { guest: true });
    expect(shape(await guest.groups())).toEqual([
      ['wiki', ['wiki-app', 'wiki-db']],
      ['web', ['web']],
    ]);
    expect(guest.find).not.toHaveBeenCalled();
  });
});
