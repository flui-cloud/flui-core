import { ApplicationReleaseService } from './application-release.service';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';

describe('a release that failed before its rollout', () => {
  const releasesOf = async (op: Record<string, unknown>) => {
    const service = new ApplicationReleaseService(
      { find: async () => [op] } as never,
      {} as never,
      {} as never,
    );
    return service.listReleases('app-1');
  };

  const op = (extra: Record<string, unknown>) => ({
    id: 'op-1',
    resourceId: 'app-1',
    createdAt: new Date('2026-12-19T15:59:17Z'),
    metadata: { imageRef: 'oven/bun:1.4.5-alpine' },
    ...extra,
  });

  it('says why, from the operation, when nothing recorded a reason on the release', async () => {
    const [release] = await releasesOf(
      op({
        status: OperationStatus.FAILED,
        errorMessage: 'Deployment.apps "probe" is invalid',
      }),
    );

    expect(release.failureReason).toBe('Deployment.apps "probe" is invalid');
  });

  it('keeps the reason the rollout recorded', async () => {
    const [release] = await releasesOf(
      op({
        status: OperationStatus.FAILED,
        errorMessage: 'other',
        metadata: { failureReason: 'ProgressDeadlineExceeded' },
      }),
    );

    expect(release.failureReason).toBe('ProgressDeadlineExceeded');
  });

  it('has no reason when it did not fail', async () => {
    const [release] = await releasesOf(
      op({ status: OperationStatus.COMPLETED, errorMessage: 'stale' }),
    );

    expect(release.failureReason).toBeNull();
  });
});
