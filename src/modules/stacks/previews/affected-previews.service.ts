import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { GithubUnansweredError } from '../../applications/utils/reported-runs';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { PullRequestFacts } from '../../preview-builds/core/preview-build.core';
import {
  PreviewPullRequestsService,
  PreviewedRepository,
} from '../../preview-builds/services/preview-pull-requests.service';
import { PreviewWorkflowsService } from '../../preview-builds/services/preview-workflows.service';
import { describeError } from '../../shared/utils/error.util';
import {
  PreviewNoteDto,
  PreviewRemovedNowDto,
} from '../dto/stack-previews-plan.dto';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import {
  Foreseen,
  PreviewLeavingService,
} from '../last-backup/preview-leaving.service';
import { LivePreviewsService } from './live-previews.service';
import { leftBehindNote } from './preview-notes.core';
import { removalNotes } from './preview-removals.core';
import { Component, Live, byPullRequest, keyOf } from './preview-settings.core';
import {
  StackPreviewSettings,
  goesAwayAt,
  isPreviewKey,
  numberIn,
  pullRequestOf,
  waitOf,
} from './stack-previews.core';

export interface Gone {
  noted: PreviewNoteDto[];
  /** Null when GitHub did not say which. */
  removesNow: PreviewRemovedNowDto[] | null;
}

/** Where to ask how a pull request is, once settings are saved. */
interface Asking {
  followed: PreviewedRepository[];
  setUp: Component[];
}

/** What becomes of the instances there are now once settings are saved. Changes nothing. */
@Injectable()
export class AffectedPreviewsService {
  private readonly logger = new Logger(AffectedPreviewsService.name);

  constructor(
    @InjectRepository(StackInstanceEntity)
    private readonly instances: Repository<StackInstanceEntity>,
    @InjectRepository(StackPullRequestEntity)
    private readonly followed: Repository<StackPullRequestEntity>,
    private readonly access: ApplicationAccessService,
    private readonly workflows: PreviewWorkflowsService,
    private readonly pullRequests: PreviewPullRequestsService,
    private readonly leaving: PreviewLeavingService,
    private readonly live: LivePreviewsService,
  ) {}

  /** Instances of pull requests Flui would no longer hear of. */
  async leftBehind(
    stack: StackEntity,
    followed: PreviewedRepository[],
    setUp: Component[],
  ): Promise<PreviewNoteDto[]> {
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
      .map(({ origin: { pullRequest }, expiresAt }) =>
        leftBehindNote(pullRequest, expiresAt),
      );
  }

  /**
   * Instances of pull requests closed already, for which there is nothing left to
   * wait for once this is saved. Without last backups any more, also those that
   * only waited for theirs, past their own end too.
   */
  async goneAtOnce(
    user: AuthenticatedUser,
    { id: stackId, name: stackName, previews }: StackEntity,
    next: StackPreviewSettings,
    followed: PreviewedRepository[],
    setUp: Component[],
  ): Promise<Gone> {
    const letsGo = !!previews?.lastBackup && !next.lastBackup;
    const sooner =
      letsGo ||
      (next.remove &&
        (!previews?.remove || waitOf(next) < waitOf(previews) || setUp.length));
    if (!sooner) return { noted: [], removesNow: [] };
    const live = await this.live.liveOf(stackId);
    const rows = await this.followed.find({ where: { stackId } });
    const going: Array<PreviewRemovedNowDto & { ended?: boolean }> = [];
    const removesNow: PreviewRemovedNowDto[] = [];
    const unknown: string[] = [];
    for (const [originKey, instance] of [...live].sort(byPullRequest)) {
      const of = pullRequestOf(originKey);
      if (!of) continue;
      const row = rows.find((r) => keyOf(r) === originKey);
      const { repository } = instance.origin.pullRequest;
      try {
        const now =
          letsGo && instance.expiresAt <= new Date()
            ? { due: instance.expiresAt, ended: true }
            : await this.closedSince(instance, row, next, { followed, setUp });
        if (!now) continue;
        const foreseen = await this.foreseen(user, instance.id, now.due, next);
        if (!foreseen) continue;
        const one = await this.toldTo(user, stackName, instance, foreseen);
        removesNow.push(one);
        going.push({ ...one, ended: now.ended });
      } catch (error) {
        if (!(error instanceof GithubUnansweredError)) throw error;
        unknown.push(`#${of.number} of ${repository}`);
      }
    }
    const noted = removalNotes(going, unknown, next.lastBackup);
    return { noted, removesNow: unknown.length ? null : removesNow };
  }

  /** When it goes for being closed, once that has come. Null when it stays. */
  private async closedSince(
    instance: Live,
    row: StackPullRequestEntity | undefined,
    next: StackPreviewSettings,
    { followed, setUp }: Asking,
  ): Promise<{ due: Date; ended: boolean } | null> {
    const of = pullRequestOf(instance.originKey);
    const facts = next.remove && (await this.factsOf(of, followed, setUp));
    if (!facts || facts.open) return null;
    const closedAt = facts.closedAt ?? row?.closedAt ?? new Date();
    const due = goesAwayAt({ open: false, closedAt }, instance, next);
    return due > new Date() ? null : { due, ended: false };
  }

  /** With nothing of the instance itself for whoever may not read it. */
  private async toldTo(
    user: AuthenticatedUser,
    stackName: string,
    instance: Live,
    foreseen: Foreseen,
  ): Promise<PreviewRemovedNowDto> {
    const mayRead = await this.access.canOnInstance(user, 'read', instance);
    return {
      repository: instance.origin.pullRequest.repository,
      number: pullRequestOf(instance.originKey).number,
      instanceId: mayRead ? instance.id : null,
      name: mayRead ? `${stackName} (${instance.code})` : null,
      backedUp: mayRead ? foreseen.backedUp : null,
      notBackedUpBecause: mayRead ? foreseen.because : null,
      stays: mayRead ? foreseen.stays : null,
    };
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
        stays: null,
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
}
