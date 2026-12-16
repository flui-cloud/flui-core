import { CliClusterRepository } from './repositories/cli-cluster.repository';
import { ConfigStorage } from './config-storage';
import { ApiClient, ApiError } from './api-client';
import { errorCodeOf, visitorErrorMessage } from './visitor-session';

export interface ClusterNodeSummary {
  serverName?: string;
  nodeType?: string;
  ipAddress?: string;
  status?: string;
}

export interface ClusterSummary {
  id: string;
  name: string;
  provider?: string;
  region?: string;
  nodeSize?: string;
  nodeCount?: number;
  status?: string;
  clusterType?: string;
  k3sVersion?: string;
  masterIpAddress?: string;
  // Absent from the API's cluster DTO, so an API-sourced BYOS *workload* has no
  // host/port/user override. Correct for provisioned providers; revisit if BYOS
  // workloads ever need addressing over a published port.
  metadata?: unknown;
  nodes?: ClusterNodeSummary[];
}

export interface ClusterListing {
  clusters: ClusterSummary[];
  /** Set when the API could not be listed; `clusters` is then local-only. */
  apiError?: string;
}

/**
 * Local store first: it holds the clusters this CLI created (the control
 * cluster), so callers keep working without a login or a reachable API.
 * Dashboard-created workload clusters only exist in the control cluster's
 * database, so anything not found locally is looked up over the API.
 */
export async function listClusters(): Promise<ClusterListing> {
  const local = (await new CliClusterRepository().find()) as ClusterSummary[];

  try {
    const storage = new ConfigStorage();
    const apiUrl = storage.getApiUrlOrThrow();
    const apiKey = storage.getApiKey();
    if (!apiKey) {
      return { clusters: local, apiError: 'not logged in (`flui auth login`)' };
    }
    const remote = await new ApiClient({ baseUrl: apiUrl, apiKey }).get<
      ClusterSummary[]
    >('/infrastructure/clusters');

    const byName = new Map(local.map((c) => [c.name.toLowerCase(), c]));
    for (const cluster of remote) {
      const key = cluster.name.toLowerCase();
      const known = byName.get(key);
      byName.set(key, known ? withNodesOf(known, cluster) : cluster);
    }
    return { clusters: [...byName.values()] };
  } catch (error) {
    if (isVisitorRefusal(error)) throw error;
    return {
      clusters: local,
      apiError: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * One cluster by id, whatever its state. The listing leaves out a deleted
 * cluster, yet a control retired by a restore still has applications on record.
 * Null when it does not exist or cannot be asked for.
 */
export async function findClusterById(
  id: string,
): Promise<ClusterSummary | null> {
  try {
    const storage = new ConfigStorage();
    const apiKey = storage.getApiKey();
    if (!apiKey) return null;
    return await new ApiClient({
      baseUrl: storage.getApiUrlOrThrow(),
      apiKey,
    }).get<ClusterSummary>(
      `/infrastructure/clusters/${encodeURIComponent(id)}`,
    );
  } catch (error) {
    if (isVisitorRefusal(error)) throw error;
    return null;
  }
}

/** A visit that ended is not a missing cluster: it must reach the person as it is. */
function isVisitorRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    visitorErrorMessage(errorCodeOf(error.details)) !== null
  );
}

/**
 * This machine's record of a cluster keeps its own fields, and gains the nodes
 * only the API knows: a worker the control bought after it was created.
 */
function withNodesOf(
  local: ClusterSummary,
  remote: ClusterSummary,
): ClusterSummary {
  const nodes = [...(local.nodes ?? [])];
  const names = new Set(nodes.map((n) => n.serverName).filter(Boolean));
  for (const node of remote.nodes ?? []) {
    if (node.serverName && !names.has(node.serverName)) nodes.push(node);
  }
  return { ...local, nodes };
}
