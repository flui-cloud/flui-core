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
  const service = new ClusterPowerManagementService(
    clusters as never,
    nodes as never,
    {} as never,
    {} as never,
    {
      getSupportedProviders: () => ['aws'],
      getProvider: () => provider,
    } as never,
  );
  jest
    .spyOn(service as any, 'updateOperationStep')
    .mockResolvedValue(undefined);
  return { service, provider, cluster, nodes, server };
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

  it('stops it once', async () => {
    const t = setup();
    t.server.status = 'running';
    await t.service.executeStopCluster('c1', 'op');
    await t.service.executeStopCluster('c1', 'op');
    expect(t.provider.powerOffServer).toHaveBeenCalledTimes(1);
  });
});
