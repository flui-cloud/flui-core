import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import {
  ApplicationAccessService,
  InstanceAct,
} from '../../applications/services/application-access.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import {
  forkRefused,
  orGithubSilent,
  pullRequestClosed,
  versionUnknown,
} from '../../preview-builds/preview-errors';
import { PreviewPullRequestsService } from '../../preview-builds/services/preview-pull-requests.service';
import { PreviewWorkflowsService } from '../../preview-builds/services/preview-workflows.service';
import { describeError } from '../../shared/utils/error.util';
import type { CopyRemap } from '../core/copy-remap.core';
import { opensUnasked } from '../core/instance-settings.core';
import {
  AskPreviewDto,
  SetStackPreviewsDto,
} from '../dto/preview-settings.dto';
import { neededOf } from '../dto/stack-copy.dto';
import {
  PreviewWorkflowChangeDto,
  PreviewWorkflowDoneDto,
  SavedStackPreviewsDto,
  StackPreviewsPlanDto,
} from '../dto/stack-previews-plan.dto';
import {
  PreviewPullRequestDto,
  StackPreviewsDto,
} from '../dto/stack-previews.dto';
import type { StackDetailResponseDto } from '../dto/stack-response.dto';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import { OPEN_NEEDS_A_PERSON } from '../services/instance-settings.service';
import { StacksService } from '../services/stacks.service';
import {
  STACK_INSTANCE_OPEN_CODE,
  STACK_NOT_SAVED_CODE,
  stackConflict,
  stackNotFound,
} from '../stack-errors';
import { AskedPreviewsService } from './asked-previews.service';
import { LivePreviewsService } from './live-previews.service';
import { PreviewCopiesService } from './preview-copies.service';
import { planNotes, saidIn } from './preview-notes.core';
import { PreviewPersonService } from './preview-person.service';
import { PreviewPlaceService } from './preview-place.service';
import { assertAgreed } from './preview-removals.core';
import {
  Component,
  keyOf,
  notSetUp,
  pullRequestDto,
  sharedOf,
  switchesOf,
} from './preview-settings.core';
import { ShownPreviewsService } from './shown-previews.service';
import { clusterFor, previewKey } from './stack-previews.core';
import { StackPreviewsService } from './stack-previews.service';

/** The settings of the previews of one stack, for whoever may change that stack. */
@Injectable()
export class StackPreviewSettingsService {
  private readonly logger = new Logger(StackPreviewSettingsService.name);

  constructor(
    @InjectRepository(StackEntity)
    private readonly rows: Repository<StackEntity>,
    @InjectRepository(StackPullRequestEntity)
    private readonly followed: Repository<StackPullRequestEntity>,
    @InjectRepository(StackInstanceEntity)
    private readonly instances: Repository<StackInstanceEntity>,
    private readonly stacks: StacksService,
    private readonly access: ApplicationAccessService,
    private readonly places: PreviewPlaceService,
    private readonly workflows: PreviewWorkflowsService,
    private readonly pullRequests: PreviewPullRequestsService,
    private readonly previews: StackPreviewsService,
    private readonly copies: PreviewCopiesService,
    private readonly persons: PreviewPersonService,
    private readonly live: LivePreviewsService,
    private readonly show: ShownPreviewsService,
    private readonly asking: AskedPreviewsService,
  ) {}

  async get(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
  ): Promise<StackPreviewsDto> {
    const { view, stack } = await this.open(user, projectId, stackId);
    return this.show.shown(view, stack);
  }

  /** What saving this would do, in Flui and in the repositories. Changes nothing. */
  async plan(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: SetStackPreviewsDto,
  ): Promise<StackPreviewsPlanDto> {
    const { view, stack } = await this.open(user, projectId, stackId);
    const { next, setUp, takeAway, problems, noted, removesNow, copy } =
      await this.asking.asked(user, view, stack, dto);
    const adds = await this.added(setUp, problems);
    const takesAway = await this.takenAway(takeAway);
    const open =
      next.comment &&
      (view.partial
        ? opensUnasked(stack.instanceDefaults, [])
        : await this.wouldBeOpen(
            user,
            stack,
            next.clusterId ?? stack.clusterId,
            copy,
          ));
    return {
      ...switchesOf(next),
      adds,
      takesAway,
      blocked: problems.map((p) => ({
        code: (p.getResponse() as { code: string }).code,
        message: p.message,
      })),
      copiedAsIs: copy?.copiedAsIs ?? [],
      toConfirm: copy?.toConfirm ?? [],
      needed: neededOf(copy?.needed ?? []),
      removesNow,
      ...saidIn([
        ...noted,
        ...planNotes({
          stack,
          next,
          copy,
          open,
          builds: !!adds.length,
        }),
      ]),
    };
  }

  /** The repositories first: nothing is turned on when one of them could not be set up. */
  async set(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: SetStackPreviewsDto,
  ): Promise<SavedStackPreviewsDto> {
    const { view, stack } = await this.open(user, projectId, stackId);
    const { next, setUp, takeAway, problems, noted, removesNow } =
      await this.asking.asked(user, view, stack, dto);
    if (problems.length) throw problems[0];
    if (dto.removes) {
      assertAgreed(dto.removes, removesNow, next.lastBackup);
    }
    const changed = await this.change(setUp, takeAway, dto.delivery);
    if (next.create && !stack.previews?.create) {
      // After the repositories: one Flui just opened there is not to be followed.
      next.since = new Date().toISOString();
      await this.leaveThoseOpen(stack);
    }
    const { affected } = await this.rows.update(
      { id: stack.id, deletedAt: IsNull() },
      { previews: next as never },
    );
    if (!affected) throw stackNotFound();
    // What stood in the way may not any more.
    await this.followed.update({ stackId: stack.id }, { retryAt: null });
    await this.writeAgain(stack.id);
    return {
      ...(await this.show.shown(view, { ...stack, previews: next })),
      changed,
      ...saidIn(noted),
      removesNow,
    };
  }

  /** Also for a stack with everything off, and again for one that was removed or stopped. */
  async ask(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    { number, repository, dataChecked }: AskPreviewDto,
    { agent = false }: { agent?: boolean } = {},
  ): Promise<PreviewPullRequestDto> {
    const { view, stack } = await this.open(user, projectId, stackId);
    if (view.partial) {
      throw new ForbiddenException(
        'You cannot read every application of this stack, so you cannot copy it.',
      );
    }
    const apps = await this.show.componentsOf(view);
    const repositories = await this.pullRequests.repositoriesOf(
      apps.map(({ app }) => app.id),
    );
    if (!repositories.length) throw notSetUp();
    const wanted = repository?.toLowerCase();
    const [chosen, another] = repositories.filter(
      (r) => !wanted || r.repositoryFullName.toLowerCase() === wanted,
    );
    if (!chosen || another) {
      throw new BadRequestException(
        `Say which repository the pull request is in: ${repositories.map((r) => r.repositoryFullName).join(', ')}.`,
      );
    }
    const facts = await this.pullRequests
      .find(chosen.applicationIds[0], number)
      .catch(orGithubSilent);
    if (!facts) {
      throw versionUnknown(
        `${chosen.repositoryFullName} has no pull request #${number}.`,
      );
    }
    if (facts.fork && !stack.forkPreviews) throw forkRefused(number);
    if (!facts.open) throw pullRequestClosed(number);
    const clusterId = clusterFor(stack, facts);
    const askedBy = await this.persons.person(user, stack, clusterId, [
      'create',
    ]);
    const live = await this.instances.findOne({
      where: {
        stackId: stack.id,
        originKey: previewKey(chosen.githubRepositoryId, number),
        cleaningSince: IsNull(),
      },
    });
    if (live) await this.access.assertCanOnInstance(user, 'update', live);
    if (facts.fork) {
      await this.places.assertApart(stack, live?.clusterId ?? clusterId);
    } else if (!live) {
      await this.places.assertReady(clusterId);
    }
    if (
      !live &&
      !facts.fork &&
      (agent || user.temporaryInstancesOnly) &&
      (await this.wouldBeOpen(user, stack, clusterId))
    ) {
      if (user.temporaryInstancesOnly) {
        throw new ForbiddenException(OPEN_NEEDS_A_PERSON);
      }
      throw stackConflict(
        STACK_INSTANCE_OPEN_CODE,
        'The temporary instances of this stack are open to anybody, without a sign-in, when nobody says otherwise, so a person has to ask for this one. Or change that for the stack first.',
      );
    }
    const vouched =
      dataChecked && live?.state === StackInstanceState.NEEDS_CHECK
        ? live.generation
        : null;
    const id = await this.previews.ask(stack, chosen, facts, askedBy, vouched);
    void this.previews
      .follow(stack, chosen, facts)
      .catch((error) =>
        this.logger.warn(
          `Pull request #${number} waits for a round: ${describeError(error)}`,
        ),
      );
    const row = await this.followed.findOne({ where: { id } });
    return pullRequestDto(row, live, stack.previews);
  }

  /** Unless it shares applications with its stack, which is asked only where the stack opens the others. */
  private async wouldBeOpen(
    user: AuthenticatedUser,
    { id: stackId, projectId, slug, instanceDefaults }: StackEntity,
    clusterId: string,
    known: CopyRemap | null = null,
  ): Promise<boolean> {
    if (instanceDefaults?.signIn !== false) return false;
    try {
      const copy =
        known ??
        (await this.copies.rehearse(user, {
          projectId,
          stackId,
          slug,
          clusterId,
        }));
      return opensUnasked(instanceDefaults, sharedOf(copy));
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      return true;
    }
  }

  /** The stack, for whoever may read it and once it is saved. */
  async open(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
  ): Promise<{ view: StackDetailResponseDto; stack: StackEntity }> {
    const view = await this.stacks.get(user, projectId, stackId);
    if (!view.saved) {
      throw stackConflict(
        STACK_NOT_SAVED_CODE,
        'Save this stack before setting up previews of its pull requests.',
      );
    }
    const stack = await this.rows.findOne({
      where: { id: view.id, deletedAt: IsNull() },
    });
    if (!stack) throw stackNotFound();
    return { view, stack };
  }

  /** Turning it on is about what comes next, not about every pull request open today. */
  private async leaveThoseOpen({ id: stackId }: StackEntity): Promise<void> {
    const open = await this.followed.find({ where: { stackId, open: true } });
    const live = await this.live.liveOf(stackId);
    for (const row of open) {
      if (row.wantedAs || live.has(keyOf(row))) continue;
      await this.followed.update(
        { id: row.id },
        { settledSha: row.headSha, note: null },
      );
    }
  }

  /** GitHub may let Flui write by now where it did not. */
  private async writeAgain(stackId: string): Promise<void> {
    for (const { id, open, comment } of await this.followed.find({
      where: { stackId },
    })) {
      if (!comment?.refused.length || !(open || comment.there)) continue;
      await this.followed.update(
        { id },
        { comment: { ...comment, said: null } as never },
      );
    }
  }

  /** In whose name it will be done, when both that person and the credential that asks may do it. */
  person(
    user: AuthenticatedUser,
    stack: StackEntity,
    clusterId: string,
    acts: InstanceAct[],
  ): Promise<string> {
    return this.persons.person(user, stack, clusterId, acts);
  }

  /** Those of the stack the caller may read, by the names an instance has them under. */
  componentsOf(view: StackDetailResponseDto): Promise<Component[]> {
    return this.show.componentsOf(view);
  }

  private async added(
    setUp: Component[],
    problems: ConflictException[],
  ): Promise<PreviewWorkflowChangeDto[]> {
    const adds: PreviewWorkflowChangeDto[] = [];
    for (const { app, name } of setUp) {
      try {
        const { repository, branch, path, secrets, workflowYaml } =
          await this.workflows.plan(app.id).catch(orGithubSilent);
        adds.push({
          component: name,
          repository,
          branch,
          path,
          secrets,
          workflowYaml,
        });
      } catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        problems.push(error);
      }
    }
    return adds;
  }

  private async takenAway(
    takeAway: Component[],
  ): Promise<PreviewWorkflowChangeDto[]> {
    const takesAway: PreviewWorkflowChangeDto[] = [];
    for (const { app, name } of takeAway) {
      const left = await this.workflows.leftovers(app.id);
      if (!left) continue;
      const { repository, branch, path, secrets } = left;
      takesAway.push({
        component: name,
        repository,
        branch,
        path,
        secrets,
        workflowYaml: null,
      });
    }
    return takesAway;
  }

  private async change(
    setUp: Component[],
    takeAway: Component[],
    delivery: SetStackPreviewsDto['delivery'],
  ): Promise<PreviewWorkflowDoneDto[]> {
    const changed: PreviewWorkflowDoneDto[] = [];
    for (const { app, name } of setUp) {
      const { pullRequestUrl } = await this.workflows
        .install(app.id, { delivery })
        .catch(orGithubSilent);
      changed.push({
        component: name,
        pullRequestUrl: pullRequestUrl ?? null,
        left: [],
      });
    }
    for (const { app, name } of takeAway) {
      const { pullRequestUrl, left } = await this.workflows
        .remove(app.id, { delivery })
        .catch(orGithubSilent);
      changed.push({
        component: name,
        pullRequestUrl: pullRequestUrl ?? null,
        left: left
          ? [
              `${left.path} in ${left.repository}`,
              ...left.secrets.map((s) => `the secret ${s}`),
              ...left.packages.map((p) => `the package ${p}`),
            ]
          : [],
      });
    }
    return changed;
  }
}
