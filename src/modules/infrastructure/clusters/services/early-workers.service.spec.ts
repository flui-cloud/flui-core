jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { CreationCancelled } from '../utils/cluster-lifecycle.util';
import { EarlyWorkersService } from './early-workers.service';

const CLUSTER = {
  id: 'c-1',
  name: 'wl',
  provider: 'ovh',
  region: 'GRA11',
  nodeSize: 'd2-4',
  clusterType: 'workload',
  masterPrivateIp: '10.1.0.2',
  masterIpAddress: '203.0.113.2',
  k3sTokenEncrypted: 'server',
  k3sAgentTokenEncrypted: 'agent',
};

function build(cluster: Record<string, unknown> = {}) {
  const orchestration = {
    prepareBootstrapKey: jest.fn(),
    buyWorkerToJoinLater: jest.fn(async (_c: unknown, index: number) => ({
      serverName: `wl-worker-${index}`,
      status: 'joining',
    })),
    awaitServerJoin: jest.fn(async (_c: unknown, node: unknown) => node),
  };
  const handOver = { tell: jest.fn().mockResolvedValue(undefined) };
  const service = new EarlyWorkersService(
    orchestration as never,
    handOver as never,
    { decrypt: (sealed: string) => `open-${sealed}` } as never,
  );
  return {
    service,
    orchestration,
    handOver,
    cluster: { ...CLUSTER, ...cluster } as never,
  };
}

describe('EarlyWorkersService', () => {
  it('buys every worker of the cluster, of its size and in its location, as plain workers', async () => {
    const { service, orchestration, cluster } = build();

    const purchase = await service.startBuying(cluster, 3, 'op-1', ['fw-1']);
    const { nodes } = await purchase.settled;

    expect(nodes).toHaveLength(3);
    expect(orchestration.prepareBootstrapKey).toHaveBeenCalledTimes(1);
    expect(orchestration.buyWorkerToJoinLater.mock.calls).toEqual(
      [1, 2, 3].map((index) => [
        cluster,
        index,
        { shape: 'd2-4', zone: 'GRA11' },
        'op-1',
        ['fw-1'],
        null,
      ]),
    );
  });

  it.each([
    ['a single server', 0, {}],
    ['servers of the person’s own', 2, { provider: 'byos' }],
    ['the cluster Flui runs on', 2, { clusterType: 'control' }],
  ])('buys nothing early for %s', async (_what, count, over) => {
    const { service, orchestration, cluster } = build(over);

    expect(await service.startBuying(cluster, count, 'op-1', [])).toBeNull();
    expect(orchestration.buyWorkerToJoinLater).not.toHaveBeenCalled();
  });

  it('tells each worker where to join, with the token of the workers', async () => {
    const { service, orchestration, handOver, cluster } = build();
    const purchase = await service.startBuying(cluster, 1, 'op-1', []);

    await service.join(cluster, purchase, 'op-1');

    expect(handOver.tell).toHaveBeenCalledWith(
      cluster,
      expect.objectContaining({ serverName: 'wl-worker-1' }),
      {
        masterIp: '10.1.0.2',
        k3sToken: 'open-agent',
        sharedStorageMasterIp: '10.1.0.2',
      },
      expect.any(Function),
    );
    expect(orchestration.awaitServerJoin).toHaveBeenCalledWith(
      cluster,
      expect.objectContaining({ serverName: 'wl-worker-1' }),
      'op-1',
      expect.any(Function),
      { k3sRole: 'agent', tailLog: true },
    );
  });

  it('gives back the provider’s own refusal when a worker was not bought', async () => {
    const { service, orchestration, cluster } = build();
    const refusal = new Error('no room for this machine');
    orchestration.buyWorkerToJoinLater.mockRejectedValue(refusal);
    const purchase = await service.startBuying(cluster, 1, 'op-1', []);

    await expect(service.join(cluster, purchase, 'op-1')).rejects.toBe(refusal);
  });

  it('lets in the workers that were bought before it says why another was not', async () => {
    const { service, orchestration, handOver, cluster } = build();
    const refusal = new Error('no room for this machine');
    orchestration.buyWorkerToJoinLater.mockImplementation(
      async (_c: unknown, index: number) => {
        if (index === 2) throw refusal;
        return { serverName: `wl-worker-${index}`, status: 'joining' };
      },
    );
    const purchase = await service.startBuying(cluster, 6, 'op-1', []);

    await expect(service.join(cluster, purchase!, 'op-1')).rejects.toBe(
      refusal,
    );
    expect(handOver.tell).toHaveBeenCalledTimes(1);
    expect(orchestration.buyWorkerToJoinLater.mock.calls.length).toBeLessThan(
      6,
    );
  });

  it('buys nothing more once the creation stopped, and lets nobody in', async () => {
    const { service, orchestration, handOver, cluster } = build();
    const purchase = await service.startBuying(cluster, 9, 'op-1', []);
    purchase!.stop();

    const { nodes, error } = await purchase!.settled;

    expect(error).toBeInstanceOf(CreationCancelled);
    expect(orchestration.buyWorkerToJoinLater.mock.calls).toHaveLength(
      nodes.length,
    );
    expect(nodes.length).toBeLessThan(9);
    await expect(
      service.join(cluster, purchase!, 'op-1'),
    ).rejects.toBeInstanceOf(CreationCancelled);
    expect(handOver.tell).not.toHaveBeenCalled();
  });

  it('buys nothing more for a cluster that is being deleted', async () => {
    const { service, orchestration, cluster } = build();
    const gone = new CreationCancelled('being deleted');
    const purchase = await service.startBuying(cluster, 2, 'op-1', [], () =>
      Promise.reject(gone),
    );

    expect((await purchase!.settled).error).toBe(gone);
    expect(orchestration.buyWorkerToJoinLater).not.toHaveBeenCalled();
  });

  it('tells a worker to mount nothing when the first server has no private address', async () => {
    const { service, handOver, cluster } = build({ masterPrivateIp: null });
    const purchase = await service.startBuying(cluster, 1, 'op-1', []);

    await service.join(cluster, purchase!, 'op-1');

    expect(handOver.tell.mock.calls[0][2]).toMatchObject({
      masterIp: '203.0.113.2',
      sharedStorageMasterIp: null,
    });
  });

  it('leaves alone a worker that an earlier attempt already let in', async () => {
    const { service, orchestration, handOver, cluster } = build();
    orchestration.buyWorkerToJoinLater.mockResolvedValue({
      serverName: 'wl-worker-1',
      status: 'ready',
    });
    const purchase = await service.startBuying(cluster, 1, 'op-1', []);

    await expect(service.join(cluster, purchase, 'op-1')).resolves.toHaveLength(
      1,
    );
    expect(handOver.tell).not.toHaveBeenCalled();
  });

  it('does not send workers over the public network when the private one has no address', async () => {
    const { service, handOver, cluster } = build({
      masterPrivateIp: null,
      metadata: { vnetConfig: { vnetId: 'v-1' } },
    });
    const purchase = await service.startBuying(cluster, 1, 'op-1', []);

    await expect(service.join(cluster, purchase, 'op-1')).rejects.toThrow(
      'no private address',
    );
    expect(handOver.tell).not.toHaveBeenCalled();
  });
});
