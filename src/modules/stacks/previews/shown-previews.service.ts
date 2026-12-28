import { HttpException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { PREVIEW_WORKFLOW_MISSING_CODE } from '../../preview-builds/preview-errors';
import { PreviewPullRequestsService } from '../../preview-builds/services/preview-pull-requests.service';
import { PreviewWorkflowsService } from '../../preview-builds/services/preview-workflows.service';
import {
  PreviewComponentDto,
  StackPreviewsDto,
} from '../dto/stack-previews.dto';
import type { StackDetailResponseDto } from '../dto/stack-response.dto';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import { ActingPersonService, isAdministrator } from './acting-person.service';
import { LivePreviewsService } from './live-previews.service';
import {
  Component,
  keyOf,
  pullRequestDto,
  switchesOf,
} from './preview-settings.core';
import { PREVIEWS_OFF, isOn } from './stack-previews.core';

/** The previews of a stack as they are now, with what keeps them from going on. */
@Injectable()
export class ShownPreviewsService {
  constructor(
    @InjectRepository(StackPullRequestEntity)
    private readonly followed: Repository<StackPullRequestEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly access: ApplicationAccessService,
    private readonly people: ActingPersonService,
    private readonly workflows: PreviewWorkflowsService,
    private readonly pullRequests: PreviewPullRequestsService,
    private readonly live: LivePreviewsService,
  ) {}

  /** Those of the stack the caller may read, by the names an instance has them under. */
  async componentsOf(view: StackDetailResponseDto): Promise<Component[]> {
    const ids = view.components.flatMap((c) => c.applications.map((a) => a.id));
    const apps = await this.applications.find({ where: { id: In(ids) } });
    return apps
      .map((app) => ({ app, name: app.componentName ?? app.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async shown(
    view: StackDetailResponseDto,
    stack: StackEntity,
  ): Promise<StackPreviewsDto> {
    const components: PreviewComponentDto[] = [];
    const readable = new Set<string>();
    const apps = await this.componentsOf(view);
    for (const { app, name } of apps) {
      const { repository, ...found } = await this.workflowOf(app.id);
      if (repository) readable.add(repository);
      components.push({
        applicationId: app.id,
        component: name,
        repository,
        ...found,
      });
    }
    const [rows, live] = await Promise.all([
      this.followed.find({
        where: { stackId: stack.id },
        order: { createdAt: 'DESC' },
        take: 200,
      }),
      this.live.liveOf(stack.id),
    ]);
    const seen = rows.filter(
      (r) => !view.partial || readable.has(r.repositoryFullName),
    );
    const followed = new Set(
      (
        await this.pullRequests.repositoriesOf(apps.map(({ app }) => app.id))
      ).map((r) => r.githubRepositoryId),
    );
    return {
      ...switchesOf(stack.previews ?? PREVIEWS_OFF),
      forks: stack.forkPreviews ?? null,
      problem: await this.problemOf(stack, readable, seen),
      components,
      pullRequests: seen.map((r) =>
        pullRequestDto(
          r,
          live.get(keyOf(r)) ?? null,
          stack.previews,
          followed.has(r.githubRepositoryId),
        ),
      ),
    };
  }

  private async workflowOf(
    applicationId: string,
  ): Promise<Pick<PreviewComponentDto, 'workflow' | 'repository' | 'reason'>> {
    try {
      const { repository } = await this.workflows.subject(applicationId);
      return {
        workflow: 'installed',
        repository: repository.repositoryFullName,
        reason: null,
      };
    } catch (error) {
      if (!(error instanceof HttpException)) throw error;
      const { code } = error.getResponse() as { code?: string };
      return {
        workflow:
          code === PREVIEW_WORKFLOW_MISSING_CODE ? 'missing' : 'not_possible',
        repository: null,
        reason: error.message,
      };
    }
  }

  private async problemOf(
    stack: StackEntity,
    readable: ReadonlySet<string>,
    rows: StackPullRequestEntity[],
  ): Promise<string | null> {
    if (!isOn(stack.previews)) return null;
    const unanswered = Object.entries(stack.previewsTrouble ?? {})
      .filter(([repository]) => readable.has(repository))
      .map(
        ([repository, why]) =>
          `Flui does not know how the pull requests of ${repository} are now, so nothing changes for them. ${why}`,
      );
    const refused = (what: 'comment' | 'status') => [
      ...new Set(
        rows
          .filter((r) => r.open && r.comment?.refused.includes(what))
          .map((r) => r.repositoryFullName),
      ),
    ];
    const comments = stack.previews.comment ? refused('comment') : [];
    const statuses = stack.previews.comment ? refused('status') : [];
    const all = [
      await this.nobodyFor(stack),
      await this.nobodyForForks(stack),
      ...unanswered,
      comments.length
        ? `GitHub does not let Flui comment on the pull requests of ${comments.join(', ')}. The previews go on without. Give the GitHub App of Flui the permission to write pull requests, then save these settings again.`
        : null,
      statuses.length
        ? `GitHub does not let Flui set the status of the commits of ${statuses.join(', ')}. The comments are written all the same. Give the GitHub App of Flui the permission to write commit statuses, then save these settings again.`
        : null,
    ].filter(Boolean);
    return all.length ? all.join(' ') : null;
  }

  private async nobodyForForks({
    forkPreviews,
    projectId,
  }: StackEntity): Promise<string | null> {
    if (!forkPreviews) return null;
    const { by, clusterId } = forkPreviews;
    const person = await this.people.find(by);
    const target = { projectId, clusterId, requestedBy: by };
    return isAdministrator(person) &&
      (await this.access.canOnInstance(person, 'create', target))
      ? null
      : 'The administrator who allowed pull requests of other repositories was removed or is no longer one, so nothing is done for them by itself. Another one has to allow them again.';
  }

  private async nobodyFor({
    previews: settings,
    projectId,
    clusterId,
  }: StackEntity): Promise<string | null> {
    if (!(settings.create || settings.recreate || settings.update)) return null;
    const person = await this.people.find(settings.by);
    const act = settings.create || settings.recreate ? 'create' : 'update';
    const may =
      person &&
      (await this.access.canOnInstance(person, act, {
        projectId,
        clusterId: settings.clusterId ?? clusterId,
        requestedBy: person.userId,
      }));
    if (may) return null;
    const why = person ? 'may no longer do it here' : 'was removed or blocked';
    return `Whoever turned this on ${why}, so nothing is made or updated by itself. Save these settings again to go on in your name.`;
  }
}
