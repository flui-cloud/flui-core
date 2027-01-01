import { listClusters } from './cluster-listing';
import { resolveAppOnAnyCluster, resolveMainApp } from './resolve-app';
import { CliAppService } from './services/cli-app.service';

jest.mock('./cluster-listing');

const app = (slug: string, projectId: string, name = 'web') => ({
  id: slug,
  name,
  slug,
  status: 'running',
  projectId,
});
const FRONT = app('web-a1', 'p1');
const COPY = app('web-b2', 'p2');
const WEB = app('web', 'p1', 'front');
const group = (a: ReturnType<typeof app>) => ({
  ...a,
  id: `g-${a.id}`,
  type: 'standalone',
  components: [a],
});

function on(apps: ReturnType<typeof app>[], projects = true) {
  const get = jest.fn(async (path: string) => {
    if (path === '/projects') {
      if (!projects) throw new Error('403');
      return [
        { id: 'p1', slug: 'shop' },
        { id: 'p2', slug: 'shop-copy' },
      ];
    }
    return path.includes('/grouped') ? apps.map(group) : apps;
  });
  return new CliAppService({ get } as never, 'c1');
}
const REFUSAL =
  '2 applications are called "web". Use the short name of the one you mean: web-a1 (project shop), web-b2 (project shop-copy).';

describe('a name carried by applications of two projects', () => {
  it.each(['getAppByName', 'resolveDeleteTarget'] as const)(
    '%s picks none of them, and says how to name one',
    async (method) => {
      await expect(on([FRONT, COPY])[method]('Web')).rejects.toThrow(
        REFUSAL.replace('"web"', '"Web"'),
      );
      await expect(on([FRONT, COPY], false)[method]('web')).rejects.toThrow(
        'the one you mean: web-a1, web-b2.',
      );
    },
  );

  it('reaches each by its short name', async () => {
    const service = on([FRONT, COPY]);
    expect((await service.getAppByName('web-b2')).id).toBe('web-b2');
    expect(await service.resolveDeleteTarget('web-b2')).toMatchObject({
      appId: 'web-b2',
    });
  });

  it('takes the short name before a name others carry', async () => {
    const service = on([FRONT, COPY, WEB]);
    expect((await service.getAppByName('web')).id).toBe('web');
    expect(await service.resolveDeleteTarget('web')).toMatchObject({
      appId: 'web',
    });
  });

  it('stops the search on every cluster, not only on its own', async () => {
    jest.mocked(listClusters).mockResolvedValue({
      clusters: [
        { id: 'c1', name: 'one' },
        { id: 'c2', name: 'two' },
      ],
    } as never);
    jest
      .spyOn(CliAppService, 'create')
      .mockImplementation(async (id) =>
        id === 'c1' ? on([FRONT, COPY]) : on([FRONT]),
      );
    await expect(resolveAppOnAnyCluster('web')).rejects.toThrow(REFUSAL);
  });

  it('names the parts of an install, unless the name is somebody else\u2019s', async () => {
    const parts = [app('wiki-db', 'p1', 'db'), app('wiki-page', 'p1', 'page')];
    jest.mocked(listClusters).mockResolvedValue({
      clusters: [
        { id: 'c1', name: 'one' },
        { id: 'c2', name: 'two' },
      ],
    } as never);
    const create = jest.spyOn(CliAppService, 'create');
    create.mockImplementation(async (id) => on(id === 'c1' ? parts : [FRONT]));
    await expect(resolveAppOnAnyCluster('wiki')).rejects.toThrow(
      '"wiki" is an install of 2 apps; name one of them: wiki-db, wiki-page.',
    );
    create.mockImplementation(async (id) =>
      on(id === 'c1' ? parts : [app('notes', 'p1', 'wiki')]),
    );
    await expect(resolveAppOnAnyCluster('wiki')).resolves.toMatchObject({
      id: 'notes',
    });
  });

  it('takes the part with an address where only that one makes sense', async () => {
    const parts = [
      { ...app('wiki-db', 'p1', 'db'), exposure: 'cluster' },
      { ...app('wiki-page', 'p1', 'page'), exposure: 'public' },
    ];
    jest.mocked(listClusters).mockResolvedValue({
      clusters: [{ id: 'c1', name: 'one' }],
    } as never);
    const create = jest.spyOn(CliAppService, 'create');
    create.mockImplementation(async () => on(parts));
    await expect(resolveMainApp('wiki')).resolves.toEqual({
      id: 'wiki-page',
      name: 'wiki-page',
    });
    create.mockImplementation(async () =>
      on(parts.map((part) => ({ ...part, exposure: 'public' }))),
    );
    await expect(resolveMainApp('wiki')).rejects.toThrow('name one of them');
  });
});
