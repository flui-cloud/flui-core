import { TopologyResponseDto } from '../dto/topology-response.dto';
import { TopologyEventType } from '../enums/topology.enums';
import { guestChange, guestTopology } from './topology-guest.util';

const app = (id: string, clusterId: string) =>
  ({
    id,
    clusterId,
    stackId: `s-${id}`,
    name: id,
    replicaCount: 2,
    primaryServerId: 'node-a',
    replicas: [
      { serverId: 'node-a', count: 1 },
      { serverId: 'node-b', count: 1 },
    ],
    ramRequestMB: 128,
    status: 'healthy',
  }) as never;

const topology = {
  version: '2',
  generatedAt: '2026-12-05T17:00:00.000Z',
  clusters: [
    {
      id: 'guests',
      name: 'demo-cluster-2',
      displayName: 'demo-cluster-2',
      counts: { apps: 1, stacks: 1, servers: 3, errors: 0, warnings: 0 },
    },
    {
      id: 'control',
      name: 'control-cluster',
      displayName: 'control-cluster',
      counts: { apps: 0, stacks: 0, servers: 1, errors: 0, warnings: 0 },
    },
  ],
  servers: [{ id: 'node-a', clusterId: 'guests' }],
  stacks: [],
  apps: [app('mine', 'guests')],
  links: [],
  clusterLinks: [{ fromClusterId: 'guests', toClusterId: 'control' }],
  projects: [],
  stats: { droppedApps: 7 },
} as unknown as TopologyResponseDto;

describe('a signed-in guest’s topology', () => {
  it('shows their applications on their space, and no machine or other cluster', () => {
    const map = guestTopology(topology);
    expect(map.servers).toEqual([]);
    expect(map.clusterLinks).toEqual([]);
    expect(map.clusters.map((c) => c.id)).toEqual(['guests']);
    expect(map.clusters[0]).toMatchObject({
      name: 'your-space',
      displayName: 'Your space',
      counts: { servers: 0 },
    });
    expect(map.apps[0]).toMatchObject({
      primaryServerId: '',
      replicas: [{ serverId: '', count: 2 }],
    });
    expect(map.stats.droppedApps).toBe(0);
    expect(JSON.stringify(map)).not.toContain('node-a');
    expect(JSON.stringify(map)).not.toContain('demo-cluster-2');
  });

  it('drops machine events and the machines inside an app’s copies', () => {
    expect(
      guestChange({
        event: TopologyEventType.SERVER_CAPACITY,
        data: { capacities: [] },
      } as never),
    ).toBeNull();
    const scaled = guestChange({
      event: TopologyEventType.APP_SCALED,
      data: {
        appId: 'mine',
        replicas: [
          { serverId: 'node-a', count: 2 },
          { serverId: 'node-b', count: 1 },
        ],
        serverId: 'node-a',
      },
    } as never);
    expect(scaled?.data).toEqual({
      appId: 'mine',
      replicas: [{ serverId: '', count: 3 }],
    });
  });
});
