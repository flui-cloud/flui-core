import { Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { AppRevisionEntity } from '../entities/app-revision.entity';
import { NEVER_QUEUED_MESSAGE } from '../services/application-deploy.service';

interface TagRelease {
  askedDigest: string | null;
  ranDigest: string | null;
  /** Made when releases already recorded their content, so it is fair to compare with. */
  atRelease: boolean;
}

/**
 * A build is rolled out by following the branch once. A version a person
 * deployed or rolled back to afterwards stands until the branch builds again.
 * A deploy that failed counts too, or the periodic check would repeat it at
 * every tick; running the build again on GitHub is how it is tried again.
 *
 * Built again, the same tag means a new content, and that is a version nobody
 * released. Only a digest known on both sides says so: with either missing the
 * tag alone decides, as it always did.
 */
export async function wasEverRolledOut(
  operations: Repository<InfrastructureOperationEntity>,
  appId: string,
  build: { imageRef: string; reported: boolean; imageDigest?: string | null },
): Promise<boolean> {
  const { imageRef, reported, imageDigest } = build;
  const query = operations
    .createQueryBuilder('op')
    .where('op.resourceId = :appId', { appId })
    .andWhere('op.operationType = :type', {
      type: OperationType.DEPLOY_APPLICATION,
    })
    .andWhere(`split_part(op.metadata->>'imageRef', '@', 1) = :imageRef`, {
      imageRef,
    })
    .andWhere(`op.errorMessage IS DISTINCT FROM :neverQueued`, {
      neverQueued: NEVER_QUEUED_MESSAGE,
    });
  if (reported) {
    query.andWhere('op.status <> :failed', {
      failed: OperationStatus.FAILED,
    });
  }
  if ((await query.getCount()) === 0) return false;
  if (!imageDigest) return true;

  const releases = await query
    .leftJoin(AppRevisionEntity, 'r', 'r.operationId = op.id::text')
    .select(
      `COALESCE(op.metadata->>'builtDigest', substring(op.metadata->>'imageRef' from '@(sha256:.+)$'))`,
      'askedDigest',
    )
    .addSelect('r.imageDigest', 'ranDigest')
    .addSelect(
      `(op.metadata->>'builtDigest' IS NOT NULL OR r.recordsImage IS TRUE)`,
      'atRelease',
    )
    .orderBy('op.createdAt', 'DESC')
    .getRawMany<TagRelease>();
  return !hasNewContent(releases, imageDigest, reported);
}

/** `releases` of one tag, newest first. */
export function hasNewContent(
  releases: TagRelease[],
  digest: string,
  reported: boolean,
): boolean {
  if (
    releases.some((r) => r.askedDigest === digest || r.ranDigest === digest)
  ) {
    return false;
  }
  const newest = releases.find((r) => r.ranDigest ?? r.askedDigest);
  return !!newest && (reported || newest.atRelease);
}
