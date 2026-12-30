import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  PreviewBuildStatus as S,
  PreviewRun,
  UNDERWAY,
} from '../core/preview-build.core';
import {
  PreviewBuild,
  PreviewBuildTarget,
  viewOf,
} from '../core/preview-build-view.core';
import { PreviewBuildEntity } from '../entities/preview-build.entity';

/** The builds on record: one for each commit that still stands, and none written over once it ended. */
@Injectable()
export class PreviewBuildRowsService {
  constructor(
    @InjectRepository(PreviewBuildEntity)
    private readonly builds: Repository<PreviewBuildEntity>,
  ) {}

  async get(id: string): Promise<PreviewBuild> {
    return this.handed(await this.byId(id));
  }

  async record(
    applicationId: string,
    target: PreviewBuildTarget,
    run: PreviewRun | null,
  ): Promise<PreviewBuildEntity> {
    await this.builds
      .createQueryBuilder()
      .insert()
      .values({
        applicationId,
        ...target,
        status: run ? S.BUILDING : S.REQUESTED,
        ...(run ? { runId: run.id, runUrl: run.url, event: run.event } : {}),
      })
      .orIgnore()
      .execute();
    const build = await this.live(applicationId, target);
    if (!build) throw new Error('The preview build was not recorded');
    return build;
  }

  /** Notes that somebody has the image now, so the cleanup leaves it for a while. */
  async handed(build: PreviewBuildEntity): Promise<PreviewBuild> {
    if (build.status !== S.READY) return viewOf(build);
    const { affected } = await this.builds.update(
      { id: build.id, status: S.READY },
      { usedAt: new Date() },
    );
    return viewOf(affected ? build : await this.byId(build.id));
  }

  live(
    applicationId: string,
    { commitSha, pullRequest, fork }: Omit<PreviewBuildTarget, 'branch'>,
  ): Promise<PreviewBuildEntity | null> {
    return this.builds.findOne({
      where: {
        applicationId,
        commitSha,
        fork,
        ...(fork ? { pullRequest } : {}),
        status: In([...UNDERWAY, S.READY]),
      },
    });
  }

  async byId(id: string): Promise<PreviewBuildEntity> {
    const build = await this.builds.findOne({ where: { id } });
    if (!build) throw new NotFoundException('Preview build not found');
    return build;
  }

  /** Nothing is written over a build that has ended. */
  async note(
    { id }: PreviewBuildEntity,
    facts: Partial<PreviewBuildEntity>,
  ): Promise<void> {
    await this.builds.update({ id, status: In(UNDERWAY) }, facts);
  }

  async fail(
    build: PreviewBuildEntity,
    errorMessage: string,
  ): Promise<PreviewBuild> {
    await this.note(build, {
      status: S.FAILED,
      errorMessage,
      completedAt: new Date(),
    });
    return this.get(build.id);
  }
}
