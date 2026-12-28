import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { PreviewBuildStatus } from '../../preview-builds/core/preview-build.core';
import {
  PreviewBuild,
  PreviewBuildsService,
} from '../../preview-builds/services/preview-builds.service';
import {
  PreviewPullRequestsService,
  PreviewedRepository,
} from '../../preview-builds/services/preview-pull-requests.service';
import {
  StackInstanceEntity,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import { quoted } from './preview-comment.core';
import { Label, Row } from './pull-request-look.core';
import { PullRequestRowsService } from './pull-request-rows.service';
import { commitOf } from './stack-previews.core';

export type BuiltPart = Label & { version: StackInstanceVersion };

/** What a pull request changes of its stack, and the builds of that. */
@Injectable()
export class PullRequestBuildsService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly builds: PreviewBuildsService,
    private readonly pullRequests: PreviewPullRequestsService,
    private readonly rows: PullRequestRowsService,
  ) {}

  /** Those the pull request changes. One that follows it already goes on doing so: its folder may have been put back since. */
  async changed(
    { number }: Row,
    labels: Label[],
    live: StackInstanceEntity | null,
  ): Promise<Label[]> {
    const touched = await this.pullRequests.touched(
      labels.map((l) => l.applicationId),
      number,
    );
    const follows = new Set(
      (live?.versions ?? [])
        .filter((v) => commitOf({ versions: [v] }, number))
        .map((v) => v.component),
    );
    return labels.filter(
      (l) => touched.includes(l.applicationId) || follows.has(l.component),
    );
  }

  /**
   * The versions of everything the pull request changes, at its last commit.
   * Null while they are being built, or once it is clear that they will not be.
   * What it does not change is not here, and keeps the version it has.
   */
  async built(
    row: Row,
    labels: Label[],
    commit: string,
    fork: boolean,
  ): Promise<BuiltPart[] | null> {
    const builds = { ...row.work.builds };
    const ready: BuiltPart[] = [];
    for (const [applicationId, buildId] of Object.entries(builds)) {
      const label = labels.find((l) => l.applicationId === applicationId);
      // It left the stack since.
      if (!label) continue;
      const build = await this.buildOf(
        applicationId,
        buildId,
        row.number,
        fork,
      );
      if (build.commitSha !== commit) return null;
      builds[applicationId] = build.id;
      if (build.id !== buildId) {
        await this.rows.write(row, {
          work: { ...row.work, builds: { ...builds } },
        });
      }
      if (build.status === PreviewBuildStatus.FAILED) {
        await this.failed(row, label, commit, build);
        return null;
      }
      if (!build.image) continue;
      ready.push({
        ...label,
        version: {
          component: label.component,
          from: 'pull_request',
          ref: String(row.number),
          commit,
          image: build.image,
        },
      });
    }
    const wanted = Object.keys(builds).filter((id) =>
      labels.some((l) => l.applicationId === id),
    );
    if (row.note || row.retryAt) await this.rows.write(row, {});
    return ready.length && ready.length === wanted.length ? ready : null;
  }

  private failed(
    row: Row,
    { component }: Label,
    commit: string,
    build: PreviewBuild,
  ): Promise<void> {
    const failed = `"${component}" could not be built from ${commit.slice(0, 7)}.`;
    const see = build.url ? ` See ${build.url}` : '';
    return this.rows.settle(
      row,
      `${failed} ${build.error ?? ''}${see}`.trim(),
      `${quoted(component)} could not be built from ${commit.slice(0, 7)}.${see}`,
    );
  }

  private async buildOf(
    applicationId: string,
    buildId: string | null,
    number: number,
    fork: boolean,
  ): Promise<PreviewBuild> {
    const known = buildId && (await this.builds.get(buildId));
    return known && known.status !== PreviewBuildStatus.EXPIRED
      ? known
      : this.builds.request({
          applicationId,
          from: 'pull_request',
          ref: String(number),
          ...(fork ? { mayBeFork: true as const } : {}),
        });
  }

  /** The components of a stack that come from a repository, by the names an instance has them under. */
  async labelsOf(
    stackId: string,
    { applicationIds }: PreviewedRepository,
    live: StackInstanceEntity | null,
  ): Promise<Label[]> {
    const [apps, members] = await Promise.all([
      this.applications.find({
        where: {
          id: In(applicationIds),
          stackId,
          stackInstanceId: IsNull(),
          deletedAt: IsNull(),
        },
      }),
      live
        ? this.applications.find({
            where: { stackInstanceId: live.id, deletedAt: IsNull() },
          })
        : [],
    ]);
    const there = new Set(members.map((m) => m.componentName));
    return apps
      .map((a) => ({
        applicationId: a.id,
        component: a.componentName ?? a.name,
      }))
      .filter((l) => !there.size || there.has(l.component));
  }
}
