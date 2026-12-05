jest.mock('../../infrastructure/shared/services/kubernetes.service', () => ({
  KubernetesService: class {},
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
    expect(view.quota.cpu.used).toBeNull();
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
});
