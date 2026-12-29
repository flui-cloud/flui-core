import { In, Repository } from 'typeorm';
import {
  ClusterNodeEntity,
  NodeStatus,
  NodeType,
} from '../entities/cluster-node.entity';
import { haRoleOf } from './ha-node-role';
import { isTemporaryNode } from './temporary-node';

/**
 * Whether the only place left for a disk is the server Flui itself uses. The
 * servers that keep a cluster available are stored as workers too, and take none.
 */
export async function hasNoWorker(
  nodes: Pick<Repository<ClusterNodeEntity>, 'find'>,
  clusterId: string,
): Promise<boolean> {
  const workers = await nodes.find({
    where: {
      clusterId,
      nodeType: NodeType.WORKER,
      status: In([NodeStatus.READY, NodeStatus.JOINING, NodeStatus.CREATING]),
    },
  });
  return workers.every((n) => isTemporaryNode(n) || haRoleOf(n) === 'server');
}
