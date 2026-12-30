import { SeveralAppsError } from '../app-by-name';
import { InstallationApi, locateApp } from './installation';

type App = { id: string; name: string; slug: string };
const on = (clusters: Record<string, App[]>): InstallationApi => ({
  me: async () => ({}),
  clusters: async () =>
    Object.keys(clusters).map((name) => ({ id: `id-${name}`, name })),
  apps: async (id) => clusters[id.replace('id-', '')],
  agentSkill: async () => ({ content: '' }),
});
const app = (id: string, name: string, slug = id): App => ({ id, name, slug });

describe('the application a link names', () => {
  it('is found by its short name before the name of another', async () => {
    const api = on({ main: [app('a', 'web'), app('s', 'front', 'web')] });
    expect(await locateApp(api, 'web')).toEqual({
      cluster: 'main',
      clusterId: 'id-main',
      appId: 's',
    });
  });

  it('is never one of several that carry the name', async () => {
    const api = on({ main: [app('a', 'web'), app('b', 'web')] });
    await expect(locateApp(api, 'web')).rejects.toThrow(
      '2 applications are called "web". Use the short name of the one you mean: a, b.',
    );
  });

  it('is never picked among several clusters, unless the link says which', async () => {
    const api = on({ main: [app('a', 'web')], edge: [app('b', 'web')] });
    await expect(locateApp(api, 'web')).rejects.toBeInstanceOf(
      SeveralAppsError,
    );
    expect(await locateApp(api, 'web', 'edge')).toMatchObject({ appId: 'b' });
  });

  it('is said to be missing when it is nowhere', async () => {
    expect(await locateApp(on({ main: [] }), 'web')).toEqual({
      missing: 'app',
    });
  });
});
