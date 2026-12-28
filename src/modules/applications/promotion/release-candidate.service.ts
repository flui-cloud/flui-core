import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull } from 'typeorm';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AppBuildStatus } from '../../app-builds/enums/app-build-status.enum';
import { PreviewBuildEntity } from '../../preview-builds/entities/preview-build.entity';
import { instanceTitle } from '../../stacks/core/instance-removal.core';
import { StackInstanceEntity } from '../../stacks/entities/stack-instance.entity';
import { AppRevisionEntity } from '../entities/app-revision.entity';
import { ApplicationEntity } from '../entities/application.entity';
import { digestIn } from '../utils/image-digest.util';
import { ReleaseCandidate } from './release-candidate.core';

/** What only a version tried in a temporary instance has to be asked before it is released. */
@Injectable()
export class ReleaseCandidateService {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  /** Null when the source is not in a temporary instance. */
  async about(
    source: ApplicationEntity,
    target: ApplicationEntity,
    revisionId: string | null,
    digest: string | null,
  ): Promise<ReleaseCandidate | null> {
    if (!source.stackInstanceId) return null;
    const { manager } = this.db;
    const instance = await manager.findOne(StackInstanceEntity, {
      where: { id: source.stackInstanceId },
      relations: { stack: true },
    });
    if (!instance) return null;
    const builds = digest
      ? await manager.find(AppBuildEntity, { where: { imageDigest: digest } })
      : [];
    const builtHere = builds.some(
      (b) =>
        b.applicationId === target.id &&
        b.status === AppBuildStatus.COMPLETED &&
        !startedByPullRequest(b.event),
    );
    return {
      code: instance.code,
      title: instanceTitle(instance),
      state: instance.state,
      sameStack: !!instance.stackId && instance.stackId === target.stackId,
      inUse: !!revisionId && revisionId === source.currentRevisionId,
      fromPullRequest:
        instance.versions.some(
          (v) => v.from === 'pull_request' && v.image?.digest === digest,
        ) ||
        (!builtHere &&
          !!digest &&
          (builds.some((b) => startedByPullRequest(b.event)) ||
            (await this.previewOfPullRequest(manager, digest)))),
      ownBuild: builtHere || (await this.ran(manager, target.id, digest)),
      others: instance.stackId
        ? await this.others(manager, instance, source, target)
        : [],
    };
  }

  private async previewOfPullRequest(
    manager: EntityManager,
    digest: string,
  ): Promise<boolean> {
    const found = await manager.find(PreviewBuildEntity, {
      where: [{ imageDigest: digest }, { reportedDigest: digest }],
    });
    return found.some(
      (b) => b.pullRequest !== null || startedByPullRequest(b.event),
    );
  }

  private async ran(
    manager: EntityManager,
    applicationId: string,
    imageDigest: string | null,
  ): Promise<boolean> {
    return (
      !!imageDigest &&
      (await manager.count(AppRevisionEntity, {
        where: { applicationId, imageDigest },
      })) > 0
    );
  }

  /** The other components that ran beside it at another version than their permanent application has. */
  private async others(
    manager: EntityManager,
    { id, stackId }: StackInstanceEntity,
    source: ApplicationEntity,
    target: ApplicationEntity,
  ): Promise<ReleaseCandidate['others']> {
    const [tried, permanent] = await Promise.all([
      manager.find(ApplicationEntity, {
        where: { stackInstanceId: id, deletedAt: IsNull() },
        order: { componentName: 'ASC' },
      }),
      manager.find(ApplicationEntity, {
        where: { stackId, stackInstanceId: IsNull(), deletedAt: IsNull() },
      }),
    ]);
    const ids = [...tried, ...permanent].flatMap(
      (a) => a.currentRevisionId ?? [],
    );
    const revisions = ids.length
      ? await manager.find(AppRevisionEntity, { where: { id: In(ids) } })
      : [];
    const digestOf = (app: ApplicationEntity) => {
      const revision = revisions.find((r) => r.id === app.currentRevisionId);
      return revision?.imageDigest ?? digestIn(revision?.imageRef) ?? null;
    };
    return tried.flatMap((from) => {
      const to = permanent.find((p) => p.componentName === from.componentName);
      const digest = digestOf(from);
      if (from.id === source.id || !to || to.id === target.id) return [];
      return digest && digest !== digestOf(to) ? [{ from, to }] : [];
    });
  }
}

const startedByPullRequest = (event?: string | null): boolean =>
  !!event?.startsWith('pull_request');
