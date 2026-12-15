import { FindOptionsOrder, FindOptionsWhere, In, IsNull, Not } from 'typeorm';
import {
  ClusterEntity,
  ClusterStatus,
  CONTROL_CLUSTER_TYPES,
} from '../entities/cluster.entity';

/** Statuses that mean somebody said the cluster is gone. */
export const RETIRED_CLUSTER_STATUSES: readonly ClusterStatus[] = [
  ClusterStatus.DELETED,
  ClusterStatus.LOST,
];

/** Rows nobody retired: no restore, delete or rebuild has marked them gone. */
export function notRetiredWhere(): FindOptionsWhere<ClusterEntity> {
  return {
    deletedAt: IsNull(),
    status: Not(In([...RETIRED_CLUSTER_STATUSES])),
  };
}

/**
 * The cluster this installation runs on. A platform restore brings the old
 * installation's control row back beside the one the new installation seeded,
 * retired, so every lookup of "the control cluster" must skip retired rows;
 * legacy rows still carry the `observability` type.
 */
export function liveControlWhere(
  extra: FindOptionsWhere<ClusterEntity> = {},
): FindOptionsWhere<ClusterEntity> {
  return {
    clusterType: In([...CONTROL_CLUSTER_TYPES]),
    ...notRetiredWhere(),
    ...extra,
  };
}

export const LIVE_CONTROL_ORDER: FindOptionsOrder<ClusterEntity> = {
  createdAt: 'DESC',
};
