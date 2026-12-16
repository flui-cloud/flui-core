import { CliClusterRepository } from './repositories/cli-cluster.repository';
import {
  ClusterEntity,
  ClusterStatus,
} from 'src/modules/infrastructure/clusters/entities/cluster.entity';
import { findClusterById, listClusters } from './cluster-listing';

export interface ResolvedCluster {
  id: string;
  name: string;
  entity: ClusterEntity;
}

export interface ClusterRef {
  id: string;
  name: string;
  /** Deleted, as a control is once a restore replaces it; only read by id. */
  retired?: boolean;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An id the live listing does not carry, asked for on its own. A retired
 * cluster is returned only to a caller that only reads its records.
 */
async function clusterOutsideListing(
  ref: string,
  allowRetired: boolean,
): Promise<ClusterRef | null> {
  if (!UUID_RE.test(ref)) return null;
  const cluster = await findClusterById(ref);
  if (!cluster) return null;
  if (
    cluster.status !== ClusterStatus.DELETED &&
    cluster.status !== ClusterStatus.LOST
  ) {
    return { id: cluster.id, name: cluster.name };
  }
  if (!allowRetired) {
    throw new Error(
      `Cluster ${cluster.name} (${cluster.id}) is retired. Its applications can still be listed with \`flui app list --cluster ${cluster.id}\`.`,
    );
  }
  return { id: cluster.id, name: cluster.name, retired: true };
}

/**
 * Like {@link resolveCluster}, but also resolves workload clusters, which exist
 * only in the control cluster's database and never in this CLI's local store.
 * Returns the reference alone — callers needing the stored entity (kubeconfig,
 * K3s token, BYOS host) must use {@link resolveCluster}, which is local-only.
 * With `allowRetired`, a deleted cluster's id resolves too, marked retired.
 */
export async function resolveClusterRef(
  clusterFlag?: string,
  opts: { allowRetired?: boolean } = {},
): Promise<ClusterRef> {
  const { clusters, apiError } = await listClusters();

  if (clusterFlag) {
    const needle = clusterFlag.toLowerCase();
    const match = clusters.find(
      (c) => c.id === clusterFlag || c.name.toLowerCase() === needle,
    );
    if (match) return { id: match.id, name: match.name };
    const byId = await clusterOutsideListing(
      clusterFlag,
      opts.allowRetired === true,
    );
    if (byId) return byId;
  }

  if (clusters.length === 0) {
    const why = apiError ? ` (API lookup failed: ${apiError})` : '';
    throw new Error(`No clusters found${why}. Run \`flui env create\` first.`);
  }

  if (clusterFlag) {
    const degraded = apiError
      ? `\nWorkload clusters could not be listed: ${apiError}`
      : '';
    throw new Error(
      `Cluster "${clusterFlag}" not found. Available clusters:\n` +
        clusters.map((c) => `  • ${c.name}  (${c.id})`).join('\n') +
        degraded,
    );
  }

  if (clusters.length === 1) {
    return { id: clusters[0].id, name: clusters[0].name };
  }

  throw new Error(
    `Multiple clusters found. Specify one with --cluster <name-or-id>:\n` +
      clusters.map((c) => `  • ${c.name}  (${c.id})`).join('\n'),
  );
}

/**
 * Resolves which cluster to target for a CLI command.
 *
 * Resolution order:
 *   1. --cluster flag provided → match by ID or name (exact, case-insensitive)
 *   2. No flag + exactly 1 cluster stored locally → use it
 *   3. No flag + multiple clusters → error with list + hint
 *   4. No clusters at all → error asking to run `flui env create`
 */
export async function resolveCluster(
  clusterFlag?: string,
): Promise<ResolvedCluster> {
  const repo = new CliClusterRepository();
  const all = await repo.find();

  if (all.length === 0) {
    throw new Error('No clusters found locally. Run `flui env create` first.');
  }

  if (clusterFlag) {
    const needle = clusterFlag.toLowerCase();
    const match = all.find(
      (c) => c.id === clusterFlag || c.name.toLowerCase() === needle,
    );
    if (!match) {
      const list = all.map((c) => `  • ${c.name}  (${c.id})`).join('\n');
      throw new Error(
        `Cluster "${clusterFlag}" not found. Available clusters:\n${list}`,
      );
    }
    return { id: match.id, name: match.name, entity: match };
  }

  if (all.length === 1) {
    return { id: all[0].id, name: all[0].name, entity: all[0] };
  }

  const list = all.map((c) => `  • ${c.name}  (${c.id})`).join('\n');
  throw new Error(
    `Multiple clusters found. Specify one with --cluster <name-or-id>:\n${list}`,
  );
}
