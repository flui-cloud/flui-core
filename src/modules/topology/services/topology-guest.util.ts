import { TopologyResponseDto } from '../dto/topology-response.dto';
import { TopologyAppDto } from '../dto/topology-app.dto';
import { TopologyEventType } from '../enums/topology.enums';
import { assembleResponse } from './topology-assembly.util';
import type { TopologyChange } from './topology-events.service';

const GUEST_SPACE = { name: 'your-space', displayName: 'Your space' };

/** Where an application runs is told as a number of copies, never as a machine. */
function placeless(app: TopologyAppDto): TopologyAppDto {
  return {
    ...app,
    primaryServerId: '',
    replicas:
      app.replicaCount > 0 ? [{ serverId: '', count: app.replicaCount }] : [],
  };
}

/**
 * A signed-in demo guest's map: their own applications and how they connect,
 * already narrowed to what they may read, on the one cluster that holds them,
 * named as their space. Other clusters, the machines under this one and how
 * many applications the map left out belong to the installation and to the
 * other guests on it.
 */
export function guestTopology(
  topology: TopologyResponseDto,
): TopologyResponseDto {
  const holding = new Set(topology.apps.map((app) => app.clusterId));
  const clusters = topology.clusters
    .filter((cluster) => holding.has(cluster.id))
    .map((cluster) => ({
      ...cluster,
      ...GUEST_SPACE,
      counts: { ...cluster.counts, servers: 0 },
    }));
  return {
    ...assembleResponse({
      clusters,
      servers: [],
      stacks: topology.stacks,
      apps: topology.apps.map(placeless),
      links: topology.links,
      clusterLinks: [],
      projects: topology.projects,
      droppedApps: 0,
    }),
    generatedAt: topology.generatedAt,
  };
}

const MACHINE_EVENTS = new Set<TopologyEventType>([
  TopologyEventType.SERVER_ADDED,
  TopologyEventType.SERVER_REMOVED,
  TopologyEventType.SERVER_CAPACITY,
]);

/** The same for a live change: nothing about machines, and no machine in an app's copies. */
export function guestChange(change: TopologyChange): TopologyChange | null {
  if (MACHINE_EVENTS.has(change.event)) return null;
  const data = { ...change.data };
  if (data.app) data.app = placeless(data.app);
  if (data.replicas) {
    const count = data.replicas.reduce((sum, r) => sum + r.count, 0);
    data.replicas = count > 0 ? [{ serverId: '', count }] : [];
  }
  delete data.server;
  delete data.serverId;
  delete data.capacities;
  return { ...change, data };
}
