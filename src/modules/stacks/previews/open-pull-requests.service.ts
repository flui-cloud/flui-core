import { Injectable } from '@nestjs/common';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { GithubUnansweredError } from '../../applications/utils/reported-runs';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { forkRefused } from '../../preview-builds/preview-errors';
import {
  PreviewPullRequestsService,
  PreviewedRepository,
} from '../../preview-builds/services/preview-pull-requests.service';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { isUnused } from '../data/instance-data.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { PreviewWantedAs } from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { failedToWake } from '../sleep/instance-sleep.core';
import { InstanceSleepService } from '../sleep/instance-sleep.service';
import { ActingPersonService, isAdministrator } from './acting-person.service';
import { PreviewPlaceService } from './preview-place.service';
import { DATA_IN_DOUBT, IN_FLUI, LOOK_AGAIN_MS } from './preview-stops.core';
import {
  Look,
  Row,
  isVouched,
  settledAt,
  wantedNow,
} from './pull-request-look.core';
import { PullRequestInstancesService } from './pull-request-instances.service';
import { PullRequestRowsService } from './pull-request-rows.service';
import { clusterFor, commitOf } from './stack-previews.core';

const NOBODY =
  'whoever it would be made for can no longer make temporary instances here: they were removed or blocked, or lost the permission. Somebody who can has to save the preview settings again, or ask for this one.';

/** Whether the data in an instance goes with the history of its commits, and what is said of it. */
interface Rewrite {
  throwsAway?: true;
  unknown?: true;
  note?: string;
}

/** Whether an open pull request is owed something now, and in whose name. What it is owed is made elsewhere. */
@Injectable()
export class OpenPullRequestsService {
  constructor(
    private readonly rows: PullRequestRowsService,
    private readonly states: StackInstancesRepository,
    private readonly access: ApplicationAccessService,
    private readonly people: ActingPersonService,
    private readonly pullRequests: PreviewPullRequestsService,
    private readonly sleep: InstanceSleepService,
    private readonly places: PreviewPlaceService,
    private readonly instances: PullRequestInstancesService,
  ) {}

  async bring(look: Look): Promise<void> {
    const { row, stack, repository, facts, live } = look;
    const moved = facts.headSha !== row.headSha;
    await this.markSeen(look, moved);
    const wantedAs = await this.wantedAs(look, moved);
    if (!(await this.isDue(look, wantedAs))) return;
    if (row.retryAt && row.retryAt > new Date()) return;
    if (await this.isHeld(look, wantedAs)) return;
    const vouched = isVouched(row, live);
    // Data somebody looked at and found good is never thrown away for its history.
    const rewrite = vouched
      ? {}
      : await this.rewriteOf(row, stack, repository, live);
    const startsOver =
      live?.state === StackInstanceState.NEEDS_CHECK &&
      isUnused(await this.states.dataOf(live.id), live.dataWanted);
    if (
      live?.state === StackInstanceState.NEEDS_CHECK &&
      !startsOver &&
      !rewrite.throwsAway &&
      !vouched
    ) {
      await this.leaveToSomebody(row, rewrite);
      return;
    }
    const clusterId = clusterFor(stack, facts);
    const actor = await this.actorFor(look, wantedAs, clusterId);
    if (!actor) return;
    if (isAsleep(live)) {
      await this.sleep.wakeUp(live);
      return;
    }
    if (facts.fork) {
      await this.places.assertApart(stack, live?.clusterId ?? clusterId);
    } else if (!live) {
      await this.places.assertReady(clusterId);
    }
    await this.instances.give(look, {
      actor,
      clusterId,
      startsOver,
      throwsAway: !!rewrite.throwsAway,
      note: rewrite.note,
    });
  }

  /** What GitHub says of it now, and the commit its instance runs already. */
  private async markSeen(
    { row, stack: { previews: settings }, repository, facts, live }: Look,
    moved: boolean,
  ): Promise<void> {
    const { headSha } = facts;
    const reopened = !row.open;
    if (reopened || moved) {
      await this.rows.write(row, {
        open: true,
        closedAt: null,
        headSha,
        repositoryFullName: repository.repositoryFullName,
        work: null,
      });
    }
    if (reopened && !live) {
      const again = settings?.recreate && (row.instanceId || settings.create);
      await this.rows.write(row, {
        ...settledAt(moved ? row.settledSha : headSha),
        ...(again ? { settledSha: null, wantedAs: 'reopened' as const } : {}),
      });
    }
    if (
      live?.state === StackInstanceState.READY ||
      live?.state === StackInstanceState.ASLEEP
    ) {
      const runs = commitOf(live, row.number);
      if (row.settledSha !== headSha && runs === headSha) {
        await this.rows.write(row, {
          ...settledAt(headSha),
          instanceId: live.id,
        });
      }
    }
  }

  private async wantedAs(
    { row, stack: { previews: settings }, live }: Look,
    moved: boolean,
  ): Promise<PreviewWantedAs | null> {
    // On data of the original only the commit a person asked for runs, and not one pushed after.
    const wantedAs =
      live?.realData && moved
        ? null
        : wantedNow(row, settings, { live: !!live, moved });
    if (wantedAs !== row.wantedAs) await this.rows.write(row, { wantedAs });
    return wantedAs;
  }

  private async isDue(
    { row, stack: { previews: settings }, facts: { headSha }, live }: Look,
    wantedAs: PreviewWantedAs | null,
  ): Promise<boolean> {
    const due = live
      ? row.settledSha !== headSha && (settings?.update || wantedAs)
      : !!wantedAs;
    if (due) return true;
    if (!live && row.instanceId && row.settledSha !== headSha) {
      // Somebody removed it, or it ended, before this commit got there.
      await this.rows.write(row, settledAt(headSha));
    } else if ((row.note || row.work) && row.settledSha !== headSha) {
      await this.rows.write(row, { work: null });
    }
    return false;
  }

  /** Whether something keeps the commit from its instance, which is then said. */
  private async isHeld(
    { row, stack, facts, live }: Look,
    wantedAs: PreviewWantedAs | null,
  ): Promise<boolean> {
    if (facts.fork && !stack.forkPreviews) {
      await this.rows.settle(row, forkRefused(row.number).message);
      return true;
    }
    if (facts.fork) {
      const held = await this.heldBack(stack, live);
      if (held) {
        await this.rows.write(row, {
          work: null,
          note: held,
          publicNote: IN_FLUI,
        });
        return true;
      }
    }
    if (live?.realData && wantedAs !== 'asked') {
      await this.rows.write(row, {
        work: null,
        note: 'Its instance holds data of the original, so a new commit does not run there by itself. Look at the commit, then ask for the preview again to have it there.',
        publicNote: IN_FLUI,
      });
      return true;
    }
    if (isAsleep(live) && (wantedAs !== 'asked' || failedToWake(live))) {
      await this.rows.write(row, {
        work: null,
        publicNote:
          'The preview is asleep. It takes the last commit once somebody opens it.',
        note: 'Its instance is asleep. It takes the last commit once it is awake.',
      });
      return true;
    }
    return false;
  }

  /** Why nothing is done for a fork although forks are allowed. */
  private async heldBack(
    { forkPreviews: { by, clusterId } }: StackEntity,
    live: StackInstanceEntity | null,
  ): Promise<string | null> {
    if (!isAdministrator(await this.people.find(by))) {
      return 'Nothing is done for it: whoever allowed pull requests of other repositories is no longer an administrator of Flui. One has to allow them again.';
    }
    return live && live.clusterId !== clusterId
      ? 'Its instance is on another cluster than the one such pull requests may run on now, so it gets no new commit. Remove it and ask for it again to have it there.'
      : null;
  }

  private leaveToSomebody(row: Row, rewrite: Rewrite): Promise<void> {
    return this.rows.write(row, {
      work: null,
      ...(rewrite.unknown
        ? { retryAt: new Date(Date.now() + LOOK_AGAIN_MS) }
        : {}),
      publicNote: DATA_IN_DOUBT,
      note: [
        rewrite.note,
        'The data of its instance may be half changed, so a new commit does not run there by itself. Look at the data, then ask for this pull request again and say that the data is good.',
      ]
        .filter(Boolean)
        .join(' '),
    });
  }

  /** Whoever it is done in the name of, when they may do it now. */
  private async actorFor(
    { row, stack, facts, live }: Look,
    wantedAs: PreviewWantedAs | null,
    clusterId: string,
  ): Promise<AuthenticatedUser | null> {
    const { by = null } =
      (facts.fork ? stack.forkPreviews : stack.previews) ?? {};
    const actor = await this.people.find(
      wantedAs === 'asked' ? row.askedBy : by,
    );
    const may =
      actor &&
      (await this.access.canOnInstance(
        actor,
        live ? 'update' : 'create',
        live ?? {
          projectId: stack.projectId,
          clusterId,
          requestedBy: actor.userId,
        },
      ));
    if (may) return actor;
    await this.rows.write(row, {
      note: `Nothing is done for it: ${NOBODY}`,
      publicNote: IN_FLUI,
    });
    return null;
  }

  /** Whether the data of an instance goes with the history its commits had, when the stack asks for that. */
  private async rewriteOf(
    { number, headSha }: Row,
    { previews }: StackEntity,
    { applicationIds: [applicationId] }: PreviewedRepository,
    live: StackInstanceEntity | null,
  ): Promise<Rewrite> {
    const ran = live && commitOf(live, number);
    if (previews?.onForcePush !== 'recreate' || !ran || ran === headSha) {
      return {};
    }
    const keeps = (why: string) => ({
      unknown: true as const,
      note: `Its data was kept, because Flui could not find out whether the history of the pull request was rewritten. ${why}`,
    });
    let follows: boolean | null;
    try {
      follows = await this.pullRequests.follows(applicationId, headSha, ran);
    } catch (error) {
      if (!(error instanceof GithubUnansweredError)) throw error;
      return keeps(error.message);
    }
    if (follows === null) {
      return keeps(
        `GitHub cannot compare ${headSha.slice(0, 7)} with ${ran.slice(0, 7)}, which ran before.`,
      );
    }
    if (follows) return {};
    return live.realData
      ? {
          note: 'The history of the pull request was rewritten. Its instance was given data of the original, so its data was kept.',
        }
      : {
          throwsAway: true,
          note: 'The history of the pull request was rewritten, so the data of its instance was thrown away and made again.',
        };
  }
}

const isAsleep = (live: StackInstanceEntity | null): boolean =>
  live?.state === StackInstanceState.ASLEEP;
