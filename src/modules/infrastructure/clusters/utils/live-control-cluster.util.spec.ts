import { FindOperator } from 'typeorm';
import {
  ClusterEntity,
  ClusterStatus,
  ClusterType,
  CONTROL_CLUSTER_TYPES,
} from '../entities/cluster.entity';
import {
  liveControlWhere,
  notRetiredWhere,
  RETIRED_CLUSTER_STATUSES,
} from './live-control-cluster.util';
import { isRetired } from './rebuild-scope.util';

function operator(value: unknown): FindOperator<unknown> {
  expect(value).toBeInstanceOf(FindOperator);
  return value as FindOperator<unknown>;
}

describe('liveControlWhere', () => {
  it('excludes exactly the statuses isRetired calls retired', () => {
    for (const status of Object.values(ClusterStatus)) {
      expect(RETIRED_CLUSTER_STATUSES.includes(status)).toBe(
        isRetired({ status } as ClusterEntity),
      );
    }
  });

  it('skips rows with a deletion date and retired statuses', () => {
    const where = notRetiredWhere();
    expect(operator(where.deletedAt).type).toBe('isNull');
    const status = operator(where.status);
    expect(status.type).toBe('not');
    expect(status.child?.type).toBe('in');
    expect(status.value).toEqual([...RETIRED_CLUSTER_STATUSES]);
  });

  it('covers every control type, legacy observability included', () => {
    const types = operator(liveControlWhere().clusterType).value;
    expect(types).toEqual([...CONTROL_CLUSTER_TYPES]);
    expect(types).toEqual(
      expect.arrayContaining([ClusterType.CONTROL, ClusterType.OBSERVABILITY]),
    );
  });

  it('lets a caller narrow it without losing the retired filter', () => {
    const where = liveControlWhere({ clusterType: ClusterType.CONTROL });
    expect(where.clusterType).toBe(ClusterType.CONTROL);
    expect(operator(where.deletedAt).type).toBe('isNull');
  });
});
