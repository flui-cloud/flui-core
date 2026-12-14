jest.mock('@kubernetes/client-node', () => ({}));
import { AppManagementService } from './app-management.service';
import { runtimeView } from '../../mcp/tools/application-views.util';

const QUOTA_MESSAGE =
  'pods "web-6d55c4d789-tjkps" is forbidden: exceeded quota: sandbox-quota, requested: limits.cpu=500m, used: limits.cpu=1250m, limited: limits.cpu=1500m';

function runtimeOf(replicas: { desired: number; ready: number }) {
  const kubernetes = {
    getResourceDetail: jest.fn().mockResolvedValue({
      replicas,
      containers: [],
      conditions: [
        { type: 'Available', status: 'True', message: 'ok' },
        { type: 'ReplicaFailure', status: 'True', message: QUOTA_MESSAGE },
      ],
    }),
    getPodMetrics: jest.fn().mockResolvedValue([]),
    listPodsByLabel: jest.fn().mockResolvedValue([]),
  };
  const service = new AppManagementService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    kubernetes as never,
    {} as never,
    {} as never,
    {} as never,
  );
  Object.assign(service, {
    resolveWorkloadKind: jest
      .fn()
      .mockResolvedValue({ kind: 'Deployment', name: 'web' }),
    placementOf: jest.fn().mockResolvedValue([]),
    restartPendingOf: jest.fn().mockResolvedValue(null),
    roomWait: jest.fn().mockResolvedValue(null),
  });
  return (
    service as unknown as {
      buildRuntimeResponse: (
        app: unknown,
        kubeconfig: string,
      ) => Promise<{ refused?: string | null }>;
    }
  ).buildRuntimeResponse({ id: 'a1', k8sNamespace: 'p-area-1' }, 'kc');
}

describe('copies refused by the limit of where an application runs', () => {
  it('are named in its status, as what is used and of how much', async () => {
    const runtime = await runtimeOf({ desired: 3, ready: 1 });
    expect(runtime.refused).toBe(
      'You have used 1250m of the 1500m CPU (limit) your trial allows. Remove something you no longer need, or ask for less.',
    );
  });

  it('are not reported once every copy asked for is running', async () => {
    const runtime = await runtimeOf({ desired: 1, ready: 1 });
    expect(runtime.refused).toBeNull();
  });

  it('reach an agent with what to do about them', () => {
    const view = runtimeView({
      deploymentName: 'web',
      replicas: { desired: 3, ready: 1 },
      refused:
        'You have used 1250m of the 1500m CPU (limit) your trial allows.',
    }) as Record<string, unknown>;
    expect(view.refused).toContain('1500m');
    expect(view.refusedMeans).toMatch(/fewer copies/);
  });
});
