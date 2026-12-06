jest.mock('../../infrastructure/shared/services/kubernetes.service', () => ({
  KubernetesService: class {},
}));
jest.mock('../../security/vulnerability-feed.service', () => ({
  VulnerabilityFeedService: class {},
}));
jest.mock('../../management/services/management.service', () => ({
  ManagementService: class {},
}));

import { SandboxTenantState } from '../entities/sandbox-tenant.entity';
import { loadSandboxConfig } from '../sandbox.config';
import { SandboxSpaceService } from './sandbox-space.service';

const build = (opts: {
  tenant?: Record<string, unknown> | null;
  used?: Record<string, string>;
  fail?: boolean;
}) => {
  const reads: Array<{ name: string; namespace: string }> = [];
  const tenants = {
    findOne: jest.fn(async () => opts.tenant ?? null),
  };
  const clusters = {
    findOne: jest.fn(async () => ({
      id: 'c1',
      name: 'demo-cluster-2',
      provider: 'hetzner',
      region: 'nbg1',
      kubeconfigEncrypted: 'sealed',
      masterIpAddress: '10.0.0.1',
    })),
  };
  const applications = {
    find: jest.fn(async () => [
      {
        id: 'a1',
        name: 'notes',
        slug: 'notes-x1',
        status: 'running',
        replicas: 1,
        resources: { cpu: { request: '100m' }, memory: { request: '128Mi' } },
      },
    ]),
  };
  const k8s = {
    getKubeClient: () => ({
      coreApi: {
        readNamespacedResourceQuota: async (q: {
          name: string;
          namespace: string;
        }) => {
          reads.push(q);
          if (opts.fail) throw new Error('unreachable');
          return { status: { used: opts.used ?? {} } };
        },
      },
    }),
  };
  const encryption = { decrypt: () => 'kubeconfig' };
  const service = new SandboxSpaceService(
    tenants as never,
    clusters as never,
    applications as never,
    k8s as never,
    encryption as never,
    loadSandboxConfig({ SANDBOX_ENABLED: 'true' }),
    {
      get: () => ({
        getCapabilitiesService: (provider: string) => ({
          getProviderInfo: async () => ({
            pricingUrl: `https://${provider}.example/prices`,
          }),
          getSupportedInstanceTypes: async () =>
            provider === 'contabo'
              ? [
                  {
                    id: 'CLOUD-VPS-10',
                    cpu: 4,
                    memory: 8192,
                    disk: 76800,
                    available: true,
                    pricing: { hourly: 0.0062, monthly: 4.5, currency: 'EUR' },
                  },
                ]
              : [],
        }),
        getNodeSizes: async (provider: string) => {
          if (provider === 'ovh') return [];
          if (provider !== 'hetzner') throw new Error('No active API token');
          return [
            {
              name: 'cx23',
              cores: 2,
              memory: 4,
              disk: 40,
              architecture: 'x86',
              bareMetal: false,
              supportsHourlyBilling: true,
              prices: [{ location: 'fsn1', priceMonthly: { net: '6.70' } }],
            },
            {
              name: 'cx33',
              cores: 4,
              memory: 8,
              disk: 80,
              architecture: 'x86',
              bareMetal: false,
              supportsHourlyBilling: true,
              prices: [{ location: 'fsn1', priceMonthly: { net: '10.90' } }],
            },
          ];
        },
        forCluster: async () => ({
          feedGeneratedAt: '2026-12-12T06:00:00Z',
          images: [
            {
              namespace: 'p-area-1',
              component: 'uptime',
              image: 'u:1',
              assessed: true,
              findings: [],
            },
            {
              namespace: 'p-area-9',
              component: 'other',
              image: 'o:1',
              assessed: true,
              findings: [],
            },
          ],
        }),
      }),
    } as never,
  );
  return { service, reads };
};

const tenant = {
  id: 't1',
  clusterId: 'c1',
  namespace: 'p-area-1',
  state: SandboxTenantState.CLAIMED,
};

describe('SandboxSpaceService', () => {
  it('tells a guest what their space may use, what it uses and where it runs, and nothing of the machines', async () => {
    const { service, reads } = build({
      tenant,
      used: { 'requests.cpu': '100m', 'requests.memory': '128Mi', pods: '1' },
    });
    const view = await service.view('u1');
    expect(reads).toEqual([{ name: 'sandbox-quota', namespace: 'p-area-1' }]);
    expect(view).toMatchObject({
      hasArea: true,
      clusterId: 'c1',
      provider: 'hetzner',
      region: 'nbg1',
      quota: {
        cpu: { used: '100m' },
        memory: { used: '128Mi' },
        storage: { used: '0' },
        pods: { used: '1' },
      },
      applications: [
        { id: 'a1', name: 'notes', cpuRequest: '100m', memoryRequest: '128Mi' },
      ],
    });
    expect(JSON.stringify(view)).not.toContain('demo-cluster-2');
    expect(JSON.stringify(view)).not.toContain('10.0.0.1');
  });

  it('counts nothing used before the first deploy', async () => {
    const { service, reads } = build({ tenant: null });
    const view = await service.view('u1');
    expect(view.hasArea).toBe(false);
    expect(view.quota.cpu.used).toBe('0');
    expect(reads).toEqual([]);
    expect((await service.quotaFor('u1')).cpu.used).toBe('0');
  });

  it('leaves use unknown when the quota cannot be read', async () => {
    const { service } = build({ tenant, fail: true });
    const view = await service.view('u1');
    expect(view.hasArea).toBe(true);
    expect(view.quota.memory.used).toBeNull();
    expect(view.quota.memory.hard).toBeTruthy();
  });

  it('reads the vulnerabilities of the guest\u2019s own images only', async () => {
    const { service } = build({ tenant });
    const out = await service.vulnerabilities('u1');
    expect(out.images.map((i) => i.component)).toEqual(['uptime']);
    const none = await build({ tenant: null }).service.vulnerabilities('u1');
    expect(none.images).toEqual([]);
  });

  it('estimates a Flui of the guest\u2019s own, and says which providers it cannot price', async () => {
    const { service } = build({
      tenant,
      used: { 'requests.cpu': '350m', 'requests.memory': '840Mi' },
    });
    const out = await service.estimate('u1');
    expect(out.needs).toMatchObject({
      cores: 3,
      memoryGb: 5,
      flui: { cores: 2, memoryGb: 4 },
    });
    const hetzner = out.options.find((o) => o.provider === 'hetzner');
    expect(hetzner).toMatchObject({
      priced: true,
      source: 'catalogue',
      serverType: 'cx33',
      monthlyNet: 10.9,
      pricingUrl: 'https://hetzner.example/prices',
    });
    const scaleway = out.options.find((o) => o.provider === 'scaleway');
    expect(scaleway).toMatchObject({
      priced: false,
      source: null,
      serverType: null,
      monthlyNet: null,
      pricingUrl: 'https://scaleway.example/prices',
    });
  });

  it('reads an empty catalogue as unpriced, never as nothing on offer', async () => {
    const { service } = build({ tenant, used: {} });
    const out = await service.estimate('u1');
    expect(out.options.find((o) => o.provider === 'ovh')).toMatchObject({
      priced: false,
      serverType: null,
    });
  });

  it('prices a provider whose catalogue Flui does not read from the list it keeps', async () => {
    const { service } = build({
      tenant,
      used: { 'requests.cpu': '350m', 'requests.memory': '840Mi' },
    });
    const out = await service.estimate('u1');
    expect(out.options.find((o) => o.provider === 'contabo')).toEqual({
      provider: 'contabo',
      priced: true,
      source: 'list',
      pricingUrl: 'https://contabo.example/prices',
      serverType: 'CLOUD-VPS-10',
      cores: 4,
      memoryGb: 8,
      diskGb: 75,
      location: null,
      monthlyNet: 4.5,
    });
  });
});
