jest.mock('@kubernetes/client-node', () => ({}));

import { ClusterStatus } from '../entities/cluster.entity';
import { NodeType } from '../entities/cluster-node.entity';
import { ClusterPowerManagementService } from './cluster-power-management.service';

/** A provider that names servers with letters, says "stopped" and gives a new address at every start. */
function setup() {
  const server = { status: 'stopped', public_ip: null as string | null };
  const provider = {
    getServerDetailsAsDto: jest.fn(async () => ({ ...server })),
    powerOnServer: jest.fn(async () => {
      Object.assign(server, { status: 'running', public_ip: '203.0.113.9' });
    }),
    powerOffServer: jest.fn(async () => {
      Object.assign(server, { status: 'stopped', public_ip: null });
    }),
  };
  const cluster = {
    id: 'c1',
    provider: 'aws',
    status: ClusterStatus.STOPPED,
    masterIpAddress: '198.51.100.7',
    nodes: [
      {
        id: 'n1',
        serverName: 'main-1',
        nodeType: NodeType.MASTER,
        providerResourceId: 'i-0abc',
        ipAddress: '198.51.100.7',
      },
    ],
  };
  const clusters = {
    findOne: jest.fn(async () => cluster),
    save: jest.fn(),
  };
  const nodes = { save: jest.fn() };
  const awake = { waitFor: jest.fn(async (): Promise<string[]> => []) };
  const appsStay = { hold: jest.fn(), release: jest.fn() };
  const service = new ClusterPowerManagementService(
    clusters as never,
    nodes as never,
    {} as never,
    {} as never,
    {
      getSupportedProviders: () => ['aws'],
      getProvider: () => provider,
    } as never,
    {
      powerOff: async (p: any, _c: unknown, n: any) =>
        p.powerOffServer(n.providerResourceId),
    } as never,
    awake as never,
    appsStay as never,
  );
  const steps = jest
    .spyOn(service as any, 'updateOperationStep')
    .mockResolvedValue(undefined);
  return { service, provider, cluster, nodes, server, awake, appsStay, steps };
}

describe('turning a cluster off and on', () => {
  it('starts it and follows its new address', async () => {
    const t = setup();
    await t.service.executeStartCluster('c1', 'op');
    expect(t.provider.powerOnServer).toHaveBeenCalledWith('i-0abc');
    expect(t.cluster.masterIpAddress).toBe('203.0.113.9');
    expect(t.nodes.save).toHaveBeenCalledWith(
      expect.objectContaining({ ipAddress: '203.0.113.9' }),
    );
  });

  it('does the same without an operation', async () => {
    const t = setup();
    expect(await t.service.startCluster('c1')).toMatchObject({
      servers_started: 1,
    });
    expect(t.cluster.nodes[0].ipAddress).toBe('203.0.113.9');
  });

  it('is started only once the cluster answers', async () => {
    const t = setup();
    await t.service.executeStartCluster('c1', 'op');
    expect(t.awake.waitFor).toHaveBeenCalledWith(
      t.cluster,
      new Map([['main-1', expect.any(Number)]]),
    );
    expect(t.steps.mock.calls.at(-1)?.[3]).toMatchObject({
      status: 'COMPLETED',
    });
  });

  it('says so when the servers are on and the cluster does not answer', async () => {
    const t = setup();
    t.awake.waitFor.mockResolvedValue(['main-1']);
    await t.service.executeStartCluster('c1', 'op');
    expect(t.steps.mock.calls.at(-1)?.[3]).toMatchObject({
      status: 'FAILED',
      error: expect.stringContaining('does not answer yet'),
    });
    expect(t.cluster.status).toBe(ClusterStatus.READY);
    expect(t.appsStay.release).toHaveBeenCalledWith(t.cluster);
  });

  it('keeps the apps where they are, from before the first server closes', async () => {
    const t = setup();
    t.server.status = 'running';
    t.appsStay.hold.mockImplementation(() =>
      expect(t.provider.powerOffServer).not.toHaveBeenCalled(),
    );
    await t.service.executeStopCluster('c1', 'op');
    expect(t.appsStay.hold).toHaveBeenCalledWith(t.cluster);
    expect(t.appsStay.release).not.toHaveBeenCalled();

    await t.service.executeStartCluster('c1', 'op');
    expect(t.appsStay.release).toHaveBeenCalledTimes(1);
  });

  it('lets apps in again when the provider refuses to stop a server', async () => {
    const t = setup();
    t.server.status = 'running';
    t.provider.powerOffServer.mockRejectedValue(new Error('busy'));
    await expect(t.service.executeStopCluster('c1', 'op')).rejects.toThrow(
      'busy',
    );
    expect(t.appsStay.release).toHaveBeenCalledWith(t.cluster);
  });

  it('stops it once', async () => {
    const t = setup();
    t.server.status = 'running';
    await t.service.executeStopCluster('c1', 'op');
    await t.service.executeStopCluster('c1', 'op');
    expect(t.provider.powerOffServer).toHaveBeenCalledTimes(1);
  });
});
