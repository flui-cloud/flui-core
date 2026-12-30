import { FluiRegistryPublisherService } from './flui-registry-publisher.service';

const config = (mode: 'ghcr' | 'flui') => ({
  mode,
  host: 'api.example.test',
  internalUrl: null,
  realm: null,
  service: 'flui-registry',
  issuer: 'flui-api',
  pushTokenSeconds: 900,
  pullTokenSeconds: 300,
  image: 'zot',
  storage: '1Gi',
  storageBackend: 'filesystem' as const,
  storageClass: null,
  replicas: 1,
  cacheImage: 'redis',
  keepTags: 3,
  appQuotaMb: 0,
  forkQuotaMb: 5120,
  maxRequestMb: 0,
  rateAverage: 0,
  rateBurst: 0,
  ioTimeoutSeconds: 600,
  spaceAlertPercent: 80,
  spaceAlertGib: 50,
});

describe('the instance registry, seen from the rest of Flui', () => {
  it('offers nothing while the instance does not run one', () => {
    const publisher = new FluiRegistryPublisherService(
      config('ghcr'),
      {} as never,
      {} as never,
      {} as never,
    );
    expect(publisher.host()).toBeNull();
    expect(publisher.pushTarget({ id: 'a1', slug: 'shop' })).toBeNull();
  });

  it('names where an application pushes and the secrets its build reads', () => {
    const publisher = new FluiRegistryPublisherService(
      config('flui'),
      {} as never,
      {} as never,
      {} as never,
    );
    expect(publisher.pushTarget({ id: 'A1', slug: 'my-shop' })).toEqual({
      host: 'api.example.test',
      imageName: 'api.example.test/apps/a1',
      secrets: {
        username: 'FLUI_REGISTRY_USER_MY_SHOP',
        password: 'FLUI_REGISTRY_TOKEN_MY_SHOP',
      },
    });
  });

  it('sets a workflow up on the stored choice, not on what this copy last held', async () => {
    const stored = config('flui');
    const publisher = new FluiRegistryPublisherService(
      config('ghcr'),
      {} as never,
      {} as never,
      { current: async () => stored } as never,
    );
    expect(publisher.host()).toBeNull();
    expect(await publisher.currentHost()).toBe('api.example.test');
    expect(
      (await publisher.currentPushTarget({ id: 'A1', slug: 'shop' }))
        ?.imageName,
    ).toBe('api.example.test/apps/a1');
  });

  it('revokes a deleted application’s credentials even when its images cannot be removed', async () => {
    const revoked: string[] = [];
    const publisher = new FluiRegistryPublisherService(
      config('flui'),
      {
        revokeForApplication: async (id: string) => {
          revoked.push(id);
        },
      } as never,
      {
        deleteRepository: async () => {
          throw new Error('registry unreachable');
        },
      } as never,
      {} as never,
    );
    await expect(
      publisher.forgetApplication({ id: 'a1', imageRegistryHost: 'h' }),
    ).resolves.toBeUndefined();
    expect(revoked).toEqual(['a1']);
  });

  describe('when an application goes', () => {
    const forgetting = async (
      app: { id: string; imageRegistryHost: string | null },
      mode: 'ghcr' | 'flui' = 'flui',
      failing?: string,
    ) => {
      const deleted: string[] = [];
      const publisher = new FluiRegistryPublisherService(
        config('ghcr'),
        { revokeForApplication: async () => undefined } as never,
        {
          deleteRepository: async (id: string) => {
            if (id === failing) throw new Error('down');
            deleted.push(id);
            return 1;
          },
        } as never,
        { current: async () => config(mode) } as never,
      );
      await publisher.forgetApplication(app);
      return deleted;
    };

    it('removes the images of its previews with its own', async () => {
      const app = { id: 'a1', imageRegistryHost: 'h' };
      expect(await forgetting(app)).toEqual(['a1', 'a1-previews', 'a1-forks']);
      expect(await forgetting(app, 'flui', 'a1')).toEqual([
        'a1-previews',
        'a1-forks',
      ]);
      expect(await forgetting(app, 'flui', 'a1-previews')).toEqual([
        'a1',
        'a1-forks',
      ]);
    });

    it('leaves its images on GitHub alone, and removes its previews from here', async () => {
      const app = { id: 'a1', imageRegistryHost: null as string | null };
      expect(await forgetting(app)).toEqual(['a1-previews', 'a1-forks']);
      expect(await forgetting(app, 'ghcr')).toEqual([]);
    });
  });
});
