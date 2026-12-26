jest.mock('@kubernetes/client-node', () => ({}));

import { WaitingAppPlacementService } from './waiting-app-placement.service';

const app = (over = {}) =>
  ({
    id: 'app-1',
    slug: 'store',
    k8sNamespace: 'guest',
    persistenceScope: 'dedicated',
    dedicatedNodeName: 'a',
    allowMasterPlacement: false,
    ...over,
  }) as never;

const waitingPod = (over: Record<string, any> = {}) => ({
  metadata: {
    name: 'store-0',
    ownerReferences: [{ kind: over.owner ?? 'StatefulSet' }],
  },
  spec: { volumes: [{ persistentVolumeClaim: { claimName: 'data' } }] },
  status: {
    phase: 'Pending',
    conditions: [
      { type: 'PodScheduled', status: 'False', reason: 'Unschedulable' },
    ],
    ...over.status,
  },
});

const workloads = [{ kind: 'StatefulSet' as const, name: 'store' }];

function harness(
  options: { pods?: unknown[]; claim?: unknown; room?: string | null } = {},
) {
  const coreApi = {
    readNamespacedPersistentVolumeClaim: jest
      .fn()
      .mockResolvedValue(options.claim ?? { status: { phase: 'Pending' } }),
    deleteNamespacedPod: jest.fn().mockResolvedValue({}),
  };
  const kubernetes = {
    getKubeClient: () => ({ coreApi }),
    listPodsByLabel: jest
      .fn()
      .mockResolvedValue(options.pods ?? [waitingPod()]),
    tieWorkloadToNode: jest.fn().mockResolvedValue(undefined),
  };
  const placement = {
    workerWithRoom: jest
      .fn()
      .mockResolvedValue(options.room === undefined ? 'b' : options.room),
  };
  const applications = { update: jest.fn().mockResolvedValue(undefined) };
  return {
    service: new WaitingAppPlacementService(
      kubernetes as never,
      placement as never,
      applications as never,
    ),
    coreApi,
    kubernetes,
    applications,
  };
}

describe('an app waiting on a full machine with no disk yet', () => {
  it('is tied to the machine with room instead', async () => {
    const h = harness();
    expect(await h.service.placeAgain(app(), 'k', workloads)).toBe('b');
    expect(h.kubernetes.tieWorkloadToNode).toHaveBeenCalledWith(
      'k',
      'StatefulSet',
      'guest',
      'store',
      'b',
    );
    expect(h.applications.update).toHaveBeenCalledWith('app-1', {
      dedicatedNodeName: 'b',
      allowMasterPlacement: false,
    });
    expect(h.coreApi.deleteNamespacedPod).toHaveBeenCalledTimes(1);
  });

  it('leaves the restart to a deployment, which replaces its own pod', async () => {
    const h = harness({ pods: [waitingPod({ owner: 'ReplicaSet' })] });
    await h.service.placeAgain(app(), 'k', [
      { kind: 'Deployment', name: 'store' },
    ]);
    expect(h.coreApi.deleteNamespacedPod).not.toHaveBeenCalled();
  });

  it.each([
    ['its disk exists', { claim: { status: { phase: 'Bound' } } }, {}],
    [
      'its disk is being made',
      { claim: { status: { phase: 'Pending' }, spec: { volumeName: 'pv' } } },
      {},
    ],
    [
      'something of it runs',
      {
        pods: [
          waitingPod(),
          waitingPod({ status: { phase: 'Running', conditions: [] } }),
        ],
      },
      {},
    ],
    ['no machine has room', { room: null }, {}],
    ['it keeps nothing on a machine', {}, { persistenceScope: 'shared' }],
  ])('stays where it is when %s', async (_, options, over) => {
    const h = harness(options);
    expect(await h.service.placeAgain(app(over), 'k', workloads)).toBeNull();
    expect(h.kubernetes.tieWorkloadToNode).not.toHaveBeenCalled();
    expect(h.applications.update).not.toHaveBeenCalled();
  });
});
