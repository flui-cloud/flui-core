import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  orGithubSilent,
  pullRequestClosed,
} from '../../preview-builds/preview-errors';
import { PreviewBuildsService } from '../../preview-builds/services/preview-builds.service';
import { PreviewPullRequestsService } from '../../preview-builds/services/preview-pull-requests.service';
import type {
  StackInstanceOrigin,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import {
  PreviewAnswers,
  PreviewCopiesService,
  PreviewPart,
} from './preview-copies.service';
import { isPreviewKey, previewKey } from './stack-previews.core';

type Asked = Pick<StackInstanceVersion, 'component' | 'from' | 'ref'>;

export interface AskedVersions extends Partial<PreviewAnswers> {
  versions?: StackInstanceVersion[];
  /** Set when one of them is a pull request: the instance is then the one of it. */
  originKey?: string;
  /** Those that are built. */
  parts?: PreviewPart[];
  pullRequest?: StackInstanceOrigin['pullRequest'];
}

/**
 * What a person asked to run, with the image of each pull request filled in
 * when it is built. The first pull request says which one the instance is of;
 * any other keeps the commit it has now, and does not follow its own.
 */
@Injectable()
export class PreviewVersionsService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly builds: PreviewBuildsService,
    private readonly pullRequests: PreviewPullRequestsService,
    private readonly copies: PreviewCopiesService,
  ) {}

  /** The same for a new instance, with what the commits set in it. */
  async ofNew(
    stackId: string,
    asked: Asked[] | undefined,
    originKey?: string,
  ): Promise<AskedVersions> {
    const found = await this.of(stackId, asked, originKey);
    if (!found.parts) return found;
    const { parts, ...rest } = found;
    return {
      ...rest,
      ...(await this.copies.answersOf(parts).catch(orGithubSilent)),
    };
  }

  async of(
    stackId: string,
    asked: Asked[] | undefined,
    originKey?: string,
  ): Promise<AskedVersions> {
    if (isPreviewKey(originKey)) {
      throw new BadRequestException(
        'An `originKey` that starts with "pull-request:" is one Flui gives. Choose another, or ask for the pull request itself.',
      );
    }
    // Nothing else a body may carry goes further: which image runs is never the caller's to say.
    const versions = asked?.map(
      ({ component, from, ref }): StackInstanceVersion => ({
        component,
        from,
        ref,
      }),
    );
    if (!versions?.some((v) => v.from === 'pull_request')) {
      return { versions, originKey };
    }
    if (originKey) {
      throw new BadRequestException(
        'The instance of a pull request has a key of its own, so that there is only one. Leave `originKey` out.',
      );
    }
    const apps = await this.applications.find({
      where: { stackId, stackInstanceId: IsNull(), deletedAt: IsNull() },
    });
    const answer: AskedVersions = { versions };
    const parts: PreviewPart[] = [];
    for (const version of versions) {
      if (version.from !== 'pull_request') continue;
      const app =
        apps.find((a) => (a.componentName ?? a.name) === version.component) ??
        apps.find((a) => a.name === version.component);
      const number = Number(/^#?([1-9]\d{0,8})$/.exec(version.ref)?.[1] ?? 0);
      // Refused further on, with what is wrong with it.
      if (!app || !number) continue;
      version.ref = String(number);
      const build = await this.buildOf(app.id, number).catch(orGithubSilent);
      if (build?.image) {
        version.commit = build.commitSha;
        version.image = build.image;
        parts.push({
          applicationId: app.id,
          component: app.componentName ?? app.name,
          commit: build.commitSha,
        });
      }
      if (answer.originKey) continue;
      const [repository] = await this.pullRequests.repositoriesOf([app.id]);
      answer.originKey = previewKey(repository.githubRepositoryId, number);
      answer.pullRequest = {
        repository: repository.repositoryFullName,
        number,
      };
    }
    return { ...answer, parts };
  }

  private async buildOf(applicationId: string, number: number) {
    const build = await this.builds.built({
      applicationId,
      from: 'pull_request',
      ref: String(number),
    });
    const facts = await this.pullRequests.find(applicationId, number);
    if (facts && !facts.open) throw pullRequestClosed(number);
    if (!build) return null;
    return facts?.headSha === build.commitSha ? build : null;
  }
}
