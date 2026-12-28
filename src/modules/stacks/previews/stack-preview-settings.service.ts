import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  ApplicationAccessService,
  InstanceAct,
} from '../../applications/services/application-access.service';
import { GithubUnansweredError } from '../../applications/utils/reported-runs';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { PullRequestFacts } from '../../preview-builds/core/preview-build.core';
import {
  PREVIEW_WORKFLOW_MISSING_CODE,
  forkRefused,
  orGithubSilent,
  pullRequestClosed,
  versionUnknown,
} from '../../preview-builds/preview-errors';
import {
  PreviewPullRequestsService,
  PreviewedRepository,
} from '../../preview-builds/services/preview-pull-requests.service';
import { PreviewWorkflowsService } from '../../preview-builds/services/preview-workflows.service';
import { describeError } from '../../shared/utils/error.util';
import type { StackDetailResponseDto } from '../dto/stack-response.dto';
import {
  AskPreviewDto,
  PreviewComponentDto,
  PreviewPullRequestDto,
  PreviewRemovedNowDto,
  PreviewWorkflowChangeDto,
  PreviewWorkflowDoneDto,
  SavedStackPreviewsDto,
  SetStackPreviewsDto,
  StackPreviewsDto,
  StackPreviewsPlanDto,
} from '../dto/stack-previews.dto';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import { StackInstanceAdmissionService } from '../services/stack-instance-admission.service';
import { OPEN_NEEDS_A_PERSON } from '../services/instance-settings.service';
import { StacksService } from '../services/stacks.service';
import {
  LAST_BACKUP_NOT_POSSIBLE_CODE,
  STACK_CHANGING_CODE,
  STACK_INSTANCE_OPEN_CODE,
  STACK_INSTANCE_TOO_LONG_CODE,
  STACK_NOT_SAVED_CODE,
  stackConflict,
  stackNotFound,
} from '../stack-errors';
import type { CopyRemap } from '../core/copy-remap.core';
import {
  opensUnasked,
  sharedThrough,
  inWords,
} from '../core/instance-settings.core';
import { LastBackupPlanService } from '../last-backup/last-backup-plan.service';
import {
  Foreseen,
  PreviewLeavingService,
} from '../last-backup/preview-leaving.service';
import { neededOf } from '../dto/stack-copy.dto';
import { ActingPersonService, isAdministrator } from './acting-person.service';
import { PreviewCopiesService } from './preview-copies.service';
import { PreviewPlaceService } from './preview-place.service';
import {
  LAST_BACKUPS_MEAN,
  assertAgreed,
  removalNotes,
} from './preview-removals.core';
import {
  PREVIEWS_OFF,
  StackPreviewSettings,
  clusterFor,
  commitOf,
  goesAwayAt,
  isOn,
  isPreviewKey,
  numberIn,
  previewKey,
  pullRequestOf,
  waitOf,
} from './stack-previews.core';
import { StackPreviewsService } from './stack-previews.service';

export const PREVIEWS_NOT_SET_UP_CODE = 'PREVIEWS_NOT_SET_UP';
export const PREVIEWS_NEED_A_PERSON_CODE = 'PREVIEWS_NEED_A_PERSON';

type Live = Pick<
  StackInstanceEntity,
  | 'id'
  | 'originKey'
  | 'origin'
  | 'versions'
  | 'expiresAt'
  | 'code'
  | 'projectId'
  | 'clusterId'
  | 'requestedBy'
>;
export type Component = { app: ApplicationEntity; name: string };

interface Asked {
  next: StackPreviewSettings;
  setUp: Component[];
  takeAway: Component[];
  problems: ConflictException[];
  notes: string[];
  /** Null when GitHub did not say which. */
  removesNow: PreviewRemovedNowDto[] | null;
  /** What an instance would be as the stack is now. Null when none is made, or it cannot be. */
  copy: CopyRemap | null;
}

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
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly stacks: StacksService,
    private readonly access: ApplicationAccessService,
    private readonly people: ActingPersonService,
    private readonly admission: StackInstanceAdmissionService,
    private readonly places: PreviewPlaceService,
    private readonly workflows: PreviewWorkflowsService,
    private readonly pullRequests: PreviewPullRequestsService,
    private readonly previews: StackPreviewsService,
    private readonly copies: PreviewCopiesService,
    private readonly lastBackups: LastBackupPlanService,
    private readonly leaving: PreviewLeavingService,
  ) {}

  async get(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
  ): Promise<StackPreviewsDto> {
    const { view, stack } = await this.open(user, projectId, stackId);
    return this.shown(view, stack);
  }

  /** What saving this would do, in Flui and in the repositories. Changes nothing. */
  async plan(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: SetStackPreviewsDto,
  ): Promise<StackPreviewsPlanDto> {
    const { view, stack } = await this.open(user, projectId, stackId);
    const { next, setUp, takeAway, problems, notes, removesNow, copy } =
      await this.asked(user, view, stack, dto);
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
      notes: [
        ...notes,
        ...(copy
          ? [
              copy.copiedAsIs.length
                ? 'Whoever can open a pull request in one of the repositories can run code in its instance, and so read the values it takes from this stack as they are. Give those that should not be read another value under environments.preview of flui.yaml, or make them secret.'
                : 'Whoever can open a pull request in one of the repositories can run code in its instance. It takes no value from this stack as it is.',
            ]
          : []),
        ...(copy?.toConfirm.length
          ? [
              'Some addresses lead outside the stack, so the instances go without those variables.',
            ]
          : []),
        ...(next.comment
          ? [
              `The comments can be read by whoever can read the repository. They hold the addresses of the instances, which ${opensUnasked(stack.instanceDefaults, sharedOf(copy)) ? 'anybody can open, as this stack has it for its temporary instances' : 'ask to sign in'}, and never a value or an output.`,
            ]
          : []),
        ...(next.onForcePush === 'recreate'
          ? [
              'When the history of a pull request is rewritten, the data in its instance is thrown away and made again, even after a release that may have left it half changed. An instance given data of the original keeps it.',
            ]
          : []),
        ...(adds.length
          ? ['The builds use the GitHub Actions minutes of each repository.']
          : []),
        stack.forkPreviews
          ? 'An administrator allowed pull requests of other repositories on a cluster apart, so what is on here counts for them too. Their instances take nothing from this stack.'
          : 'Pull requests of other repositories are not built, unless an administrator of Flui allows them for this stack.',
        ...(isOn(next)
          ? [
              'What Flui does by itself is done in your name, for as long as you may do it, until somebody else saves these settings.',
            ]
          : []),
      ],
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
    const { next, setUp, takeAway, problems, notes, removesNow } =
      await this.asked(user, view, stack, dto);
    if (problems.length) throw problems[0];
    if (dto.removes) {
      assertAgreed(dto.removes, removesNow, next.lastBackup);
    }
    const { delivery } = dto;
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
      ...(await this.shown(view, { ...stack, previews: next })),
      changed,
      notes,
      removesNow,
    };
  }

  /** Also for a stack with everything off, and again for one that was removed or stopped. */
  async ask(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    { number, repository }: AskPreviewDto,
    { agent = false }: { agent?: boolean } = {},
  ): Promise<PreviewPullRequestDto> {
    const { view, stack } = await this.open(user, projectId, stackId);
    if (view.partial) {
      throw new ForbiddenException(
        'You cannot read every application of this stack, so you cannot copy it.',
      );
    }
    const apps = await this.componentsOf(view);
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
    const askedBy = await this.person(user, stack, clusterId, ['create']);
    if (facts.fork) await this.places.assertApart(stack, clusterId);
    const live = await this.instances.findOne({
      where: {
        stackId: stack.id,
        originKey: previewKey(chosen.githubRepositoryId, number),
        cleaningSince: IsNull(),
      },
    });
    if (live) await this.access.assertCanOnInstance(user, 'update', live);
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
    const id = await this.previews.ask(stack, chosen, facts, askedBy);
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
  ): Promise<boolean> {
    if (instanceDefaults?.signIn !== false) return false;
    try {
      const copy = await this.copies.rehearse(user, {
        projectId,
        stackId,
        slug,
        clusterId,
      });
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

  private async asked(
    user: AuthenticatedUser,
    view: StackDetailResponseDto,
    stack: StackEntity,
    dto: SetStackPreviewsDto,
  ): Promise<Asked> {
    if (!(await this.stacks.changeable(user, stack.projectId, stack.id))) {
      throw new ForbiddenException('You are not allowed to change this stack.');
    }
    if (dto.removeAfterHours && !dto.remove) {
      throw new BadRequestException(
        '`removeAfterHours` says when `remove` does it, so it goes with `remove` turned on.',
      );
    }
    const components = await this.componentsOf(view);
    const setUp = named(dto.setUp, components);
    const takeAway = named(dto.takeAway, components);
    if (setUp.some((c) => takeAway.includes(c))) {
      throw new BadRequestException(
        'A component is either set up or taken away, not both.',
      );
    }
    for (const { app } of [...setUp, ...takeAway]) {
      await this.access.assertCan(user, IAM_PERMISSION.APP_DEPLOY, app);
    }
    const next: StackPreviewSettings = {
      ...PREVIEWS_OFF,
      create: !!dto.create,
      update: !!dto.update,
      remove: !!dto.remove,
      recreate: !!dto.recreate,
      comment: !!dto.comment,
      hours: dto.hours ?? null,
      removeAfterHours:
        (dto.remove &&
          (dto.removeAfterHours === undefined
            ? stack.previews?.removeAfterHours
            : dto.removeAfterHours)) ||
        null,
      clusterId: dto.clusterId ?? null,
      ...(dto.onForcePush ? { onForcePush: dto.onForcePush } : {}),
    };
    if (dto.lastBackup && !isOn(next)) {
      throw new BadRequestException(
        '`lastBackup` is about the instances Flui removes by itself, so it goes with one of the switches turned on.',
      );
    }
    next.lastBackup =
      isOn(next) && (dto.lastBackup ?? !!stack.previews?.lastBackup);
    const followed = await this.pullRequests.repositoriesOf(
      components.filter((c) => !takeAway.includes(c)).map(({ app }) => app.id),
    );
    const notes = await this.leftBehind(stack, followed, setUp);
    const gone = await this.goneAtOnce(user, stack, next, followed, setUp);
    notes.push(...gone.notes);
    if (!isOn(next)) {
      return {
        next,
        setUp,
        takeAway,
        problems: [],
        notes,
        removesNow: gone.removesNow,
        copy: null,
      };
    }

    const makes = next.create || next.recreate;
    const clusterId = next.clusterId ?? stack.clusterId;
    const problems: ConflictException[] = [];
    const note = (error: unknown) => {
      if (!(error instanceof ConflictException)) throw error;
      problems.push(error);
    };
    const acts: InstanceAct[] = [
      ...(makes ? (['create'] as const) : []),
      ...(next.update ? (['update'] as const) : []),
      ...(next.remove ? (['delete'] as const) : []),
    ];
    try {
      next.by = await this.person(user, stack, clusterId, acts);
    } catch (error) {
      note(error);
    }
    if (next.create) {
      next.since = stack.previews?.create
        ? stack.previews.since
        : new Date().toISOString();
    }
    if (next.hours) {
      const { maxHours } = await this.admission.limitsOf(
        this.rows.manager,
        stack.projectId,
      );
      if (next.hours > maxHours) {
        note(
          stackConflict(
            STACK_INSTANCE_TOO_LONG_CODE,
            `A temporary instance lives at most ${maxHours} hours here. Choose fewer.`,
          ),
        );
      }
    }
    if (next.lastBackup) {
      const why = await this.lastBackups.whyNotOf(stack.id, {
        user,
        by: next.by ?? ownerUserIdFor(user.userId),
      });
      if (why && dto.lastBackup) {
        note(stackConflict(LAST_BACKUP_NOT_POSSIBLE_CODE, why));
      } else if (why) {
        notes.push(
          `No last backup can be made as things are, so an instance Flui should remove by itself waits for somebody. ${why}`,
        );
      }
      notes.push(LAST_BACKUPS_MEAN);
    }
    if (makes) await this.places.assertReady(clusterId).catch(note);
    if (makes || next.update) {
      const known = await this.pullRequests.repositoriesOf(
        components.map(({ app }) => app.id),
      );
      const ready = known
        .flatMap((r) => r.applicationIds)
        .some((id) => !takeAway.some(({ app }) => app.id === id));
      if (!ready && !setUp.length) note(notSetUp());
    }
    let copy: CopyRemap | null = null;
    if (makes) {
      try {
        copy = await this.copies.rehearse(user, {
          projectId: stack.projectId,
          stackId: stack.id,
          slug: stack.slug,
          clusterId,
        });
      } catch (error) {
        if (codeOf(error) !== STACK_CHANGING_CODE) note(error);
        else {
          notes.push(
            `Flui could not check now what an instance would be. ${(error as Error).message}`,
          );
        }
      }
    }
    if (makes && stack.instanceDefaults?.signIn === false) {
      const shares = sharedOf(copy);
      notes.push(
        shares.length
          ? `The instances ask for a sign-in, unlike the others of this stack: whoever signs in and opens one uses ${inWords(shares)} through it.`
          : 'Anybody who has an address of an instance can open it, without signing in, as this stack has it for its temporary instances.',
      );
    }
    const { removesNow } = gone;
    return { next, setUp, takeAway, problems, notes, removesNow, copy };
  }

  /** Instances of pull requests Flui would no longer hear of. */
  private async leftBehind(
    stack: StackEntity,
    followed: PreviewedRepository[],
    setUp: Component[],
  ): Promise<string[]> {
    const live = await this.instances.find({
      where: { stackId: stack.id, cleaningSince: IsNull() },
    });
    const left = live.filter(
      ({ originKey, origin }) =>
        isPreviewKey(originKey) &&
        !!origin?.pullRequest &&
        !followed.some(
          (r) => numberIn(originKey, r.githubRepositoryId) !== null,
        ),
    );
    if (!left.length) return [];
    const added = await Promise.all(
      setUp.map(({ app }) =>
        this.workflows.plan(app.id).then(
          (p) => p.repository.toLowerCase(),
          () => null,
        ),
      ),
    );
    return left
      .filter(
        ({ origin }) =>
          !added.includes(origin.pullRequest.repository.toLowerCase()),
      )
      .map(({ origin: { pullRequest }, expiresAt }) => {
        const { number, repository } = pullRequest;
        return `Pull request #${number} of ${repository} has an instance, and previews are not set up there any more: Flui does not update it, nor remove it when the pull request is closed. ${endsBy(expiresAt)}`;
      });
  }

  /**
   * Instances of pull requests closed already, for which there is nothing left to
   * wait for once this is saved. Without last backups any more, also those that
   * only waited for theirs, past their own end too.
   */
  private async goneAtOnce(
    user: AuthenticatedUser,
    { id: stackId, name: stackName, previews }: StackEntity,
    next: StackPreviewSettings,
    followed: PreviewedRepository[],
    setUp: Component[],
  ): Promise<Pick<Asked, 'notes' | 'removesNow'>> {
    const letsGo = !!previews?.lastBackup && !next.lastBackup;
    const sooner =
      letsGo ||
      (next.remove &&
        (!previews?.remove || waitOf(next) < waitOf(previews) || setUp.length));
    if (!sooner) return { notes: [], removesNow: [] };
    const live = await this.liveOf(stackId);
    const rows = await this.followed.find({ where: { stackId } });
    const going: Array<PreviewRemovedNowDto & { ended?: boolean }> = [];
    const removesNow: PreviewRemovedNowDto[] = [];
    const unknown: string[] = [];
    for (const [originKey, instance] of live) {
      const of = pullRequestOf(originKey);
      if (!of) continue;
      const row = rows.find((r) => keyOf(r) === originKey);
      const { repository } = instance.origin.pullRequest;
      const name = `#${of.number} of ${repository}`;
      try {
        const ended = letsGo && instance.expiresAt <= new Date();
        let due = instance.expiresAt;
        if (!ended) {
          const facts =
            next.remove && (await this.factsOf(of, followed, setUp));
          if (!facts || facts.open) continue;
          const closedAt = facts.closedAt ?? row?.closedAt ?? new Date();
          due = goesAwayAt({ open: false, closedAt }, instance, next);
          if (due > new Date()) continue;
        }
        const foreseen = await this.foreseen(user, instance.id, due, next);
        if (!foreseen) continue;
        const mayRead = await this.access.canOnInstance(user, 'read', instance);
        const one: PreviewRemovedNowDto = {
          repository,
          number: of.number,
          instanceId: mayRead ? instance.id : null,
          name: mayRead ? `${stackName} (${instance.code})` : null,
          backedUp: mayRead ? foreseen.backedUp : null,
          notBackedUpBecause: mayRead ? foreseen.because : null,
        };
        removesNow.push(one);
        going.push({ ...one, ended });
      } catch (error) {
        if (!(error instanceof GithubUnansweredError)) throw error;
        unknown.push(name);
      }
    }
    const notes = removalNotes(going, unknown, next.lastBackup);
    return { notes, removesNow: unknown.length ? null : removesNow };
  }

  /** As Flui would remove it, in the name of whoever saves this. */
  private async foreseen(
    user: AuthenticatedUser,
    id: string,
    due: Date,
    next: StackPreviewSettings,
  ): Promise<Foreseen | null> {
    const by = ownerUserIdFor(user.userId);
    try {
      return await this.leaving.foresee(id, due, { ...next, by });
    } catch (error) {
      this.logger.warn(
        `Whether instance ${id} would be backed up is not known: ${describeError(error)}`,
      );
      return {
        backedUp: false,
        because: 'Flui could not tell now whether it can be backed up.',
      };
    }
  }

  private factsOf(
    {
      githubRepositoryId,
      number,
    }: { githubRepositoryId: string; number: number },
    followed: PreviewedRepository[],
    setUp: Component[],
  ): Promise<PullRequestFacts | null> {
    const known = followed.find(
      (r) => r.githubRepositoryId === githubRepositoryId,
    );
    return known
      ? this.pullRequests.find(known.applicationIds[0], number)
      : this.pullRequests.findIn(
          setUp.map(({ app }) => app.id),
          githubRepositoryId,
          number,
        );
  }

  /**
   * In whose name it will be done. Both have to be allowed: the credential that
   * asks now, and the person as Flui will find them later, without their sign-in.
   */
  async person(
    user: AuthenticatedUser,
    stack: StackEntity,
    clusterId: string,
    acts: InstanceAct[],
  ): Promise<string> {
    const userId = ownerUserIdFor(user.userId);
    const person = await this.people.find(userId);
    const target = {
      projectId: stack.projectId,
      clusterId,
      requestedBy: userId,
    };
    for (const act of acts) {
      await this.access.assertCanOnInstance(user, act, target);
    }
    if (acts.includes('create')) {
      await this.access.assertCanCreate(user, { ...target, inInstance: true });
    }
    const allowed =
      person &&
      (
        await Promise.all(
          acts.map((act) => this.access.canOnInstance(person, act, target)),
        )
      ).every(Boolean);
    if (allowed) return userId;
    throw stackConflict(
      PREVIEWS_NEED_A_PERSON_CODE,
      person
        ? 'Flui does this later, in your name, and what it has on record does not allow you to. A role given only by your sign-in does not count then: ask an administrator to give you access to this project in Flui.'
        : 'Flui does this later, in the name of a person. Sign in as one to ask for it.',
    );
  }

  /** Turning it on is about what comes next, not about every pull request open today. */
  private async leaveThoseOpen({ id: stackId }: StackEntity): Promise<void> {
    const open = await this.followed.find({ where: { stackId, open: true } });
    const live = await this.liveOf(stackId);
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

  private async liveOf(stackId: string): Promise<Map<string, Live>> {
    const live = await this.instances.find({
      where: { stackId, cleaningSince: IsNull() },
      select: {
        id: true,
        originKey: true,
        origin: true,
        versions: true,
        expiresAt: true,
        code: true,
        projectId: true,
        clusterId: true,
        requestedBy: true,
      },
    });
    return new Map(live.map((i) => [i.originKey, i]));
  }

  /** Those of the stack the caller may read, by the names an instance has them under. */
  async componentsOf(view: StackDetailResponseDto): Promise<Component[]> {
    const ids = view.components.flatMap((c) => c.applications.map((a) => a.id));
    const apps = await this.applications.find({ where: { id: In(ids) } });
    return apps
      .map((app) => ({ app, name: app.componentName ?? app.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private async shown(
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
      this.liveOf(stack.id),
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
    return may
      ? null
      : `Whoever turned this on ${person ? 'may no longer do it here' : 'was removed or blocked'}, so nothing is made or updated by itself. Save these settings again to go on in your name.`;
  }
}

/** Pull requests get closed between the plan somebody agreed to and saving it. */
const keyOf = (r: StackPullRequestEntity) =>
  previewKey(r.githubRepositoryId, r.number);

export const notSetUp = () =>
  stackConflict(
    PREVIEWS_NOT_SET_UP_CODE,
    'No application of this stack has previews set up, so no pull request can be built. Name the ones to set up: Flui adds a workflow to their repositories.',
  );

function named(
  names: string[] | undefined,
  components: Component[],
): Component[] {
  return [...new Set(names)].map((name) => {
    const found = components.find((c) => c.name === name);
    if (!found) {
      throw new BadRequestException(
        `The stack has no component called "${name}".`,
      );
    }
    return found;
  });
}

const sharedOf = (copy: CopyRemap | null): string[] =>
  sharedThrough(copy?.shared ?? [], undefined);

const switchesOf = ({
  create,
  update,
  remove,
  recreate,
  comment,
  hours,
  removeAfterHours,
  lastBackup,
  clusterId,
  by,
  onForcePush = 'keep',
}: StackPreviewSettings) => ({
  create,
  update,
  remove,
  recreate,
  comment: !!comment,
  hours,
  removeAfterHours: removeAfterHours ?? null,
  lastBackup: !!lastBackup,
  clusterId,
  actsAs: by,
  onForcePush,
});

const codeOf = (error: unknown): string | undefined =>
  error instanceof HttpException
    ? (error.getResponse() as { code?: string }).code
    : undefined;

const endsBy = (at: Date): string =>
  `It goes away by itself on ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC, or when somebody removes it.`;

function pullRequestDto(
  row: StackPullRequestEntity,
  live: Live | null,
  settings: StackPreviewSettings | null,
  followed = true,
): PreviewPullRequestDto {
  const state = followed || !row.open ? stateOf(row, live) : 'not_followed';
  return {
    repository: row.repositoryFullName,
    number: row.number,
    fork: row.fork,
    commit: row.headSha,
    state,
    note:
      state === 'not_followed'
        ? `Previews are not set up in ${row.repositoryFullName} any more, so Flui does not see its commits, nor when it is closed.${live ? ` ${endsBy(live.expiresAt)}` : ''}`
        : row.note,
    instanceId: live?.id ?? null,
    goesAwayAt: live && goesAwayAt(row, live, followed ? settings : null),
  };
}

function stateOf(
  row: StackPullRequestEntity,
  live: Live | null,
): PreviewPullRequestDto['state'] {
  if (!row.open) return 'closed';
  if (row.settledSha === row.headSha) {
    // A note on one that runs its last commit is about what it is made of.
    const runs = live && commitOf(live, row.number) === row.headSha;
    return row.note && !runs ? 'stopped' : 'watched';
  }
  if (row.note) return 'waiting';
  return row.work || row.wantedAs ? 'building' : 'watched';
}
