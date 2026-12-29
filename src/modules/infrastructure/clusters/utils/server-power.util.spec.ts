import type { ClusterEntity } from '../entities/cluster.entity';
import { ClusterNodeEntity, NodeType } from '../entities/cluster-node.entity';
import { isOff, isRunning, rereadAddress } from './server-power.util';

function setup(shown: string | null, role = NodeType.MASTER) {
  const node = {
    id: 'n1',
    providerResourceId: 'i-0abc',
    nodeType: role,
    ipAddress: '198.51.100.7',
  } as ClusterNodeEntity;
  const cluster = {
    id: 'c1',
    masterIpAddress: role === NodeType.MASTER ? '198.51.100.7' : '198.51.100.1',
  } as ClusterEntity;
  const store = {
    clusters: { save: jest.fn() },
    nodes: { save: jest.fn() },
  };
  const provider = {
    getServerDetailsAsDto: jest.fn(async () => ({ public_ip: shown })),
  };
  return {
    node,
    cluster,
    store,
    run: () => rereadAddress(provider as never, cluster, node, store as never),
  };
}

describe('the address a server comes back with', () => {
  it('replaces the recorded one, and the cluster’s when it is the main node', async () => {
    const t = setup('203.0.113.9');
    expect(await t.run()).toEqual({ from: '198.51.100.7', to: '203.0.113.9' });
    expect(t.node.ipAddress).toBe('203.0.113.9');
    expect(t.cluster.masterIpAddress).toBe('203.0.113.9');
    expect(t.store.nodes.save).toHaveBeenCalledWith(t.node);
    expect(t.store.clusters.save).toHaveBeenCalledWith(t.cluster);
  });

  it('leaves the cluster’s alone for any other node', async () => {
    const t = setup('203.0.113.9', NodeType.WORKER);
    await t.run();
    expect(t.cluster.masterIpAddress).toBe('198.51.100.1');
    expect(t.store.clusters.save).not.toHaveBeenCalled();
  });

  it.each(['198.51.100.7', null, '10.0.1.4'])(
    'writes nothing when the provider shows %s',
    async (shown) => {
      const t = setup(shown);
      expect(await t.run()).toBeNull();
      expect(t.node.ipAddress).toBe('198.51.100.7');
      expect(t.store.nodes.save).not.toHaveBeenCalled();
    },
  );
});

it('reads the word of every provider for a server that is off', () => {
  expect(['off', 'stopped', 'STOPPED', 'stopped in place'].every(isOff)).toBe(
    true,
  );
  expect(['running', 'stopping', '', undefined].some(isOff)).toBe(false);
  expect(isRunning('running')).toBe(true);
});
