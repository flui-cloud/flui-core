import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { RepositoriesRepository } from '../../repositories/repositories/repositories.repository';
import { KnownBuildDto, SupersededBuildDto } from '../dto/superseded-build.dto';
import { ApplicationEntity } from '../entities/application.entity';
import { GitBuildSourceConfig } from '../interfaces/source-config.interface';
import { ApplicationsRepository } from '../repositories/applications.repository';
import { GithubBuildRows } from '../utils/github-build-rows';
import { sameTag, withoutDigest } from '../utils/image-digest.util';
import { ApplicationAccessService } from './application-access.service';
import { isOlderBuild } from './release-gate.core';

/**
 * Applications that follow their branch and yet run an older build than the
 * newest one of it. Those with automatic releases off are left out: staying
 * behind is what was asked of them.
 */
@Injectable()
export class SupersededBuildsService {
  private readonly rows: GithubBuildRows;

  constructor(
    private readonly applications: ApplicationsRepository,
    private readonly repositories: RepositoriesRepository,
    private readonly access: ApplicationAccessService,
    @InjectRepository(AppBuildEntity) builds: Repository<AppBuildEntity>,
  ) {
    this.rows = new GithubBuildRows(builds);
  }

  async list(
    user: AuthenticatedUser,
    clusterId?: string,
  ): Promise<SupersededBuildDto[]> {
    const following = (await this.applications.findLiveGitBuildApps()).filter(
      (app) => app.imageRef && (!clusterId || app.clusterId === clusterId),
    );
    const behind: Omit<SupersededBuildDto, 'lastRelease'>[] = [];
    for (const app of await this.access.filterReadable(user, following)) {
      const found = await this.compare(app);
      if (found) behind.push(found);
    }
    const releases = await this.applications.findLastReleases(
      behind.map((app) => app.applicationId),
    );
    return behind.map((app) => ({
      ...app,
      lastRelease: releases.get(app.applicationId) ?? null,
    }));
  }

  private async compare(
    app: ApplicationEntity,
  ): Promise<Omit<SupersededBuildDto, 'lastRelease'> | null> {
    const branch = await this.branchOf(app);
    const newest = await this.rows.newestAccepted(app.id, branch);
    if (!newest?.imageRef || sameTag(newest.imageRef, app.imageRef))
      return null;
    const running = await this.rows.ofImage(
      app.id,
      withoutDigest(app.imageRef),
    );
    const older =
      !running?.externalRunId ||
      isOlderBuild(
        { runId: running.externalRunId },
        { runId: newest.externalRunId },
      );
    if (!older) return null;
    return {
      applicationId: app.id,
      name: app.name,
      clusterId: app.clusterId,
      branch,
      running: running?.externalRunId ? known(running) : null,
      newest: known(newest),
    };
  }

  private async branchOf(app: ApplicationEntity): Promise<string> {
    const source = app.sourceConfig as GitBuildSourceConfig;
    if (source.branch) return source.branch;
    const repository = await this.repositories.findOwnedById(
      source.repositoryId,
      app.userId,
    );
    return repository?.defaultBranch || 'main';
  }
}

function known(build: AppBuildEntity): KnownBuildDto {
  return {
    imageRef: build.imageRef,
    commitSha: build.commitSha ?? null,
    finishedAt: build.completedAt ?? null,
  };
}
