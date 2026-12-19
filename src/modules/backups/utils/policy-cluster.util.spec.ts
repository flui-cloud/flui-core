import { ClusterStatus } from '../../infrastructure/clusters/entities/cluster.entity';
import { BackupPolicyStatus } from '../enums/backup-policy-status.enum';
import {
  platformPolicyHome,
  policyClusterVerdict,
  resumedOnLiveCluster,
  retiredForGoneCluster,
} from './policy-cluster.util';

describe('what a due backup policy does about its cluster', () => {
  it('retires for a deleted, soft-deleted or vanished cluster', () => {
    expect(policyClusterVerdict(null)).toBe('retire');
    expect(policyClusterVerdict({ status: ClusterStatus.DELETED })).toBe(
      'retire',
    );
    expect(
      policyClusterVerdict({
        status: ClusterStatus.READY,
        deletedAt: new Date(),
      }),
    ).toBe('retire');
  });

  it('only skips for a lost cluster, and runs for a live one', () => {
    expect(policyClusterVerdict({ status: ClusterStatus.LOST })).toBe('skip');
    expect(policyClusterVerdict({ status: ClusterStatus.READY })).toBe('run');
  });

  it('recognises a policy retired for that reason', () => {
    expect(
      retiredForGoneCluster({ metadata: { pausedReason: 'cluster_gone' } }),
    ).toBe(true);
    expect(retiredForGoneCluster({ metadata: {} })).toBe(false);
    expect(retiredForGoneCluster({})).toBe(false);
  });
});

describe('a policy moved onto a live cluster', () => {
  const now = new Date('2026-12-19T16:00:00Z');

  it('is resumed when the loss paused it, with its next run from its schedule', () => {
    expect(
      resumedOnLiveCluster(
        {
          cronSchedule: '0 2 * * *',
          metadata: {
            pausedReason: 'cluster_gone',
            pausedAt: '2026-12-19T14:51:00Z',
            keep: 'this',
          },
        },
        now,
      ),
    ).toEqual({
      enabled: true,
      status: BackupPolicyStatus.ACTIVE,
      metadata: { keep: 'this' },
      nextRunAt: new Date('2026-12-20T02:00:00Z'),
    });
  });

  it('stays as it is when a person paused it, or nothing did', () => {
    expect(
      resumedOnLiveCluster({ metadata: { pausedReason: 'by_hand' } }, now),
    ).toBeNull();
    expect(resumedOnLiveCluster({ metadata: {} }, now)).toBeNull();
  });
});

describe('where a platform policy runs', () => {
  const policy = { clusterId: 'old-control', engineClass: 'platform' };
  const retired = { status: ClusterStatus.DELETED, deletedAt: new Date() };

  it('follows the installation from a retired control cluster to the live one', () => {
    expect(platformPolicyHome(policy, retired, 'new-control')).toBe(
      'new-control',
    );
    expect(platformPolicyHome(policy, null, 'new-control')).toBe('new-control');
  });

  it('stays where it is while its cluster lives, or with no live control cluster to go to', () => {
    expect(
      platformPolicyHome(policy, { status: ClusterStatus.READY }, 'other'),
    ).toBeNull();
    expect(platformPolicyHome(policy, retired, null)).toBeNull();
    expect(
      platformPolicyHome(
        { ...policy, clusterId: 'new-control' },
        null,
        'new-control',
      ),
    ).toBeNull();
  });

  it('leaves every other kind of policy to the rebuild', () => {
    expect(
      platformPolicyHome(
        { clusterId: 'old-control', engineClass: 'database' },
        retired,
        'new-control',
      ),
    ).toBeNull();
  });
});
