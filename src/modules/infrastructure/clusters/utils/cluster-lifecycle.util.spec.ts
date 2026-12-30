import { ClusterStatus } from '../entities/cluster.entity';
import { beingDestroyed, beyondReach } from './cluster-lifecycle.util';

describe('a cluster being destroyed', () => {
  it('is one asked to go, whether it is still going or already gone', () => {
    expect(beingDestroyed({ status: ClusterStatus.DELETING })).toBe(true);
    expect(beingDestroyed({ status: ClusterStatus.DELETION_FAILED })).toBe(
      true,
    );
    expect(beingDestroyed({ status: ClusterStatus.DELETED })).toBe(true);
    expect(
      beingDestroyed({ status: ClusterStatus.READY, deletedAt: new Date() }),
    ).toBe(true);
  });

  it('is not one that serves, or one still being created', () => {
    expect(beingDestroyed({ status: ClusterStatus.READY })).toBe(false);
    expect(beingDestroyed({ status: ClusterStatus.CREATING })).toBe(false);
  });
});

describe('a cluster nothing can be removed from any more', () => {
  it('is one that is not registered, is going, or was declared lost', () => {
    expect(beyondReach(null)).toBe(true);
    expect(beyondReach({ status: ClusterStatus.DELETED })).toBe(true);
    expect(beyondReach({ status: ClusterStatus.LOST })).toBe(true);
  });

  it('is not one that is only stopped or failing', () => {
    expect(beyondReach({ status: ClusterStatus.READY })).toBe(false);
    expect(beyondReach({ status: ClusterStatus.ERROR })).toBe(false);
  });

  it('is not one whose removal failed: what runs there still runs', () => {
    expect(beyondReach({ status: ClusterStatus.DELETION_FAILED })).toBe(false);
  });
});
