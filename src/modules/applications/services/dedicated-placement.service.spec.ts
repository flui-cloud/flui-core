jest.mock('@kubernetes/client-node', () => ({}));

import { DedicatedPlacementService } from './dedicated-placement.service';

const worker = (nodeName: string, free: number) => ({
  nodeName,
  free: { cpu: free, memory: free },
});

const harness = (
  workers: unknown[],
  nodes: { serverName: string; metadata?: unknown }[],
) => {
  const service = Object.create(
    DedicatedPlacementService.prototype,
  ) as DedicatedPlacementService;
  Object.assign(service, {
    kubernetesService: {
      listWorkerNodeCapacities: jest.fn().mockResolvedValue(workers),
    },
    clusterRepository: { findOne: jest.fn().mockResolvedValue({ nodes }) },
    resolveKubeconfig: jest.fn().mockResolvedValue('k'),
    requiredResources: () => ({ cpu: 100, memory: 100 }),
  });
  return service;
};

const app = { clusterId: 'c', dedicatedNodeName: 'a' } as never;
const temporary = { serverName: 'spare', metadata: { temporary: true } };

describe('where an app with its own disk goes', () => {
  it('never on a machine that is going back, even the roomiest', async () => {
    const service = harness(
      [worker('a', 200), worker('spare', 9000)],
      [{ serverName: 'a' }, temporary],
    );
    expect(await service.selectBestWorker(app)).toBe('a');
  });

  it('has another place only where the app fits', async () => {
    const nodes = [{ serverName: 'a' }, { serverName: 'b' }, temporary];
    expect(
      await harness(
        [worker('a', 0), worker('b', 500), worker('spare', 900)],
        nodes,
      ).workerWithRoom(app),
    ).toBe('b');
    expect(
      await harness(
        [worker('a', 0), worker('b', 50), worker('spare', 900)],
        nodes,
      ).workerWithRoom(app),
    ).toBeNull();
  });
});
