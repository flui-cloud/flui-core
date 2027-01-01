jest.mock('@kubernetes/client-node', () => ({}));

import { SystemAppCatalogService } from './system-app-catalog.service';

describe('discovery of an app a release took off the platform', () => {
  const discover = async (running: string | Error | null) => {
    const forgotten: string[] = [];
    const service = new SystemAppCatalogService(
      {
        findOne: async () => ({
          id: 'c-1',
          clusterType: 'control',
          kubeconfigEncrypted: 'enc',
        }),
      } as never,
      {
        getResource: async (
          _kc: string,
          _kind: string,
          name: string,
          namespace: string,
        ) => {
          if (name !== 'grafana') return null;
          if (running instanceof Error) throw running;
          return namespace === running ? { metadata: { name } } : null;
        },
      } as never,
      { decrypt: () => 'kubeconfig' } as never,
      {
        findByClusterIdAndCategory: async () => [
          {
            id: 'row-g',
            name: 'Grafana',
            slug: 'grafana',
            labels: { app: 'grafana' },
          },
        ],
        forgetProjection: async (id: string) => {
          forgotten.push(id);
        },
      } as never,
      {} as never,
    );
    return { forgotten, result: await service.discoverSystemApps('c-1') };
  };

  it('drops its row once the cluster no longer runs it', async () => {
    const { forgotten, result } = await discover(null);
    expect(forgotten).toEqual(['row-g']);
    expect(result.errors).toEqual([]);
  });

  it.each(['flui-control', 'flui-observability'])(
    'keeps it while it still runs in %s',
    async (namespace) => {
      expect((await discover(namespace)).forgotten).toEqual([]);
    },
  );

  it('keeps it when the cluster does not answer', async () => {
    const { forgotten, result } = await discover(new Error('no answer'));
    expect(forgotten).toEqual([]);
    expect(result.errors).toEqual([{ name: 'Grafana', error: 'no answer' }]);
  });
});
