import { isDeepStrictEqual } from 'node:util';
import {
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { GithubUnansweredError } from '../../applications/utils/reported-runs';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { lockRow, unlockRow } from '../../common/leadership/row-lock';
import {
  PreviewBuildStatus,
  PullRequestFacts,
} from '../../preview-builds/core/preview-build.core';
import { isWorkflowProposal } from '../../preview-builds/core/preview-workflow.core';
import {
  PREVIEW_FORK_WAITING_CODE,
  PREVIEW_WORKFLOW_MISSING_CODE,
  forkRefused,
} from '../../preview-builds/preview-errors';
import {
  PreviewBuild,
  PreviewBuildsService,
} from '../../preview-builds/services/preview-builds.service';
import {
  PreviewPullRequestsService,
  PreviewedRepository,
} from '../../preview-builds/services/preview-pull-requests.service';
import { describeError } from '../../shared/utils/error.util';
import type { ForkCopy } from '../core/fork-snapshot.core';
import type { CopyRemap } from '../core/copy-remap.core';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { isUnused } from '../data/instance-data.core';
import {
  StackInstanceEntity,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import {
  PreviewWantedAs,
  StackPullRequestEntity,
} from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import { InstanceQueue } from '../executor/instance-queue.service';
import { StackInstancesService } from '../executor/stack-instances.service';
import { InstanceWorkRepository } from '../repositories/instance-work.repository';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { failedToWake } from '../sleep/instance-sleep.core';
import { isLeftAsleep } from '../last-backup/last-backup.core';
import { PreviewLeavingService } from '../last-backup/preview-leaving.service';
import { InstanceSleepService } from '../sleep/instance-sleep.service';
import { StackInstanceAdmissionService } from '../services/stack-instance-admission.service';
import {
  STACK_CHANGING_CODE,
  STACK_CLONING_CODE,
  STACK_COPY_REFUSED_CODE,
  STACK_INSTANCE_ASLEEP_CODE,
  STACK_INSTANCE_BUSY_CODE,
  STACK_INSTANCE_CLUSTER_CODE,
  STACK_INSTANCE_DATA_UNCERTAIN_CODE,
  STACK_INSTANCE_DISK_CODE,
  STACK_INSTANCE_LEAVING_CODE,
  STACK_INSTANCE_LIMIT_CODE,
  STACK_INSTANCE_NO_ROOM_CODE,
  STACK_INSTANCE_TOO_LARGE_CODE,
} from '../stack-errors';
import { ActingPersonService, isAdministrator } from './acting-person.service';
import { quoted } from './preview-comment.core';
import { PreviewCommentsService } from './preview-comments.service';
import { PreviewAnswers, PreviewCopiesService } from './preview-copies.service';
import { PreviewPlaceService } from './preview-place.service';
import {
  clusterFor,
  commitOf,
  goesAwayAt,
  lookAgainIn,
  numberIn,
  previewKey,
  waitOf,
} from './stack-previews.core';

type Row = StackPullRequestEntity;
type Label = { applicationId: string; component: string };

const HOUR = 3_600_000;
/** Longer than one look may take; whoever died holding it is replaced after that. */
const HOLD_MS = 10 * 60_000;
const LOOK_AGAIN_MS = 5 * 60_000;
/** What passes without anybody touching the pull request: looked at again, and never by trying. */
const PASSES = new Set([
  STACK_INSTANCE_LIMIT_CODE,
  STACK_INSTANCE_NO_ROOM_CODE,
  STACK_INSTANCE_CLUSTER_CODE,
  STACK_INSTANCE_DISK_CODE,
  STACK_INSTANCE_TOO_LARGE_CODE,
  STACK_INSTANCE_BUSY_CODE,
  STACK_INSTANCE_ASLEEP_CODE,
  STACK_INSTANCE_LEAVING_CODE,
  STACK_INSTANCE_DATA_UNCERTAIN_CODE,
  STACK_CHANGING_CODE,
  STACK_CLONING_CODE,
  PREVIEW_WORKFLOW_MISSING_CODE,
  PREVIEW_FORK_WAITING_CODE,
]);

/** Of those, the ones GitHub is asked about each time, with the longest wait between two looks. */
const ASKS_GITHUB: Record<string, number> = {
  [PREVIEW_WORKFLOW_MISSING_CODE]: HOUR,
  [PREVIEW_FORK_WAITING_CODE]: 6 * HOUR,
};
/** How long Flui goes on looking for what somebody else's repository has to do. */
const LOOKS_FOR_MS = 24 * HOUR;

/** What of it anybody who reads the pull request may know. The rest is only in Flui. */
const PUBLIC_REASONS: Record<string, string> = {
  [STACK_INSTANCE_LIMIT_CODE]:
    'There are as many temporary instances as Flui is set to allow.',
  [STACK_INSTANCE_NO_ROOM_CODE]: 'There is no room for it on the servers now.',
  [STACK_INSTANCE_TOO_LARGE_CODE]:
    'It is larger than a temporary instance may be.',
  [STACK_COPY_REFUSED_CODE]: 'Something in the stack cannot be copied.',
  [PREVIEW_WORKFLOW_MISSING_CODE]:
    'The workflow that builds previews is not on the default branch yet.',
};
const IN_FLUI = 'The reason is in Flui.';
const publicly = (code: string | undefined): string =>
  PUBLIC_REASONS[code] ?? IN_FLUI;

/** Somebody asked for it again since: what was being done is not for that. */
class AskedMeanwhile extends Error {}

const NOBODY =
  'whoever it would be made for can no longer make temporary instances here: they were removed or blocked, or lost the permission. Somebody who can has to save the preview settings again, or ask for this one.';

/**
 * Brings what a stack has for a pull request to what its settings say it should
 * have, given how that pull request is on GitHub. It makes nothing of its own:
 * builds come from the preview builds, and an instance from the service every
 * other temporary instance comes from. Safe to repeat, and to run twice at once.
 */
@Injectable()
export class StackPreviewsService {
  private readonly logger = new Logger(StackPreviewsService.name);

  constructor(
    @InjectRepository(StackPullRequestEntity)
    private readonly rows: Repository<StackPullRequestEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(StackInstanceEntity)
    private readonly standing: Repository<StackInstanceEntity>,
    private readonly work: InstanceWorkRepository,
    private readonly instances: StackInstancesService,
    private readonly states: StackInstancesRepository,
    private readonly queue: InstanceQueue,
    private readonly admission: StackInstanceAdmissionService,
    private readonly access: ApplicationAccessService,
    private readonly people: ActingPersonService,
    private readonly builds: PreviewBuildsService,
    private readonly pullRequests: PreviewPullRequestsService,
    @InjectRepository(StackEntity)
    private readonly stacks: Repository<StackEntity>,
    private readonly copies: PreviewCopiesService,
    private readonly comments: PreviewCommentsService,
    private readonly sleep: InstanceSleepService,
    private readonly places: PreviewPlaceService,
    private readonly leaving: PreviewLeavingService,
  ) {}

  /** What Flui has something to do with in a repository, besides those open on GitHub. */
  async known(
    stack: StackEntity,
    { githubRepositoryId }: PreviewedRepository,
  ): Promise<{ all: Set<number>; toAsk: Set<number> }> {
    const [rows, instances] = await Promise.all([
      this.rows.find({ where: { stackId: stack.id, githubRepositoryId } }),
      this.standing.find({
        where: { stackId: stack.id, cleaningSince: IsNull() },
        select: { id: true, originKey: true, expiresAt: true, asleep: true },
      }),
    ]);
    const live = instances.flatMap(({ originKey, expiresAt, asleep }) => {
      const number = numberIn(originKey, githubRepositoryId);
      return number === null ? [] : [{ number, expiresAt, asleep }];
    });
    return {
      all: new Set([...rows, ...live].map(({ number }) => number)),
      toAsk: new Set([
        ...rows.filter((r) => r.open).map((r) => r.number),
        ...live
          .filter((instance) => {
            const row = rows.find((r) => r.number === instance.number);
            // A closed one is only asked about when its time is up: once reopened it is among those open.
            if (!row || row.open) return true;
            if (!stack.previews?.remove) return false;
            if (!row.closedAt) return true;
            const due = goesAwayAt(row, instance, stack.previews);
            if (due > new Date()) return false;
            // Its last backup could not be made, and a person has to look.
            return !isLeftAsleep(instance.asleep, due);
          })
          .map((i) => i.number),
      ]),
    };
  }

  /** What is written on a pull request, put right without asking GitHub how that is. */
  async tell(
    id: string,
    repository: PreviewedRepository | null,
  ): Promise<void> {
    const token = await lockRow(this.rows, id, HOLD_MS);
    if (!token) return;
    try {
      const row = await this.rows.findOne({ where: { id } });
      const stack = await this.now(row.stackId);
      if (!stack) await this.comments.forget(row);
      else if (!stack.cloning) await this.comments.say(stack, repository, row);
    } finally {
      await unlockRow(this.rows, id, token);
    }
  }

  /** A person asks for the instance of a pull request, or for its last commit in the one there is. */
  async ask(
    stack: StackEntity,
    repository: PreviewedRepository,
    facts: PullRequestFacts,
    askedBy: string,
  ): Promise<string> {
    const { id } = await this.rowOf(stack, repository, facts, null);
    await this.rows.update({ id }, {
      open: facts.open,
      closedAt: null,
      headSha: facts.headSha,
      wantedAs: 'asked',
      askedBy,
      askedAt: new Date(),
      settledSha: null,
      work: null,
      note: null,
      publicNote: null,
      retryAt: null,
    } as Partial<Row>);
    return id;
  }

  /**
   * One look at one pull request. What it was last known to be is asked again
   * before acting on a difference, with nobody else on it: of two looks that
   * read GitHub at different moments, the older one changes nothing.
   */
  async follow(
    { id: stackId, previews }: StackEntity,
    repository: PreviewedRepository,
    seen: PullRequestFacts,
  ): Promise<void> {
    const key = previewKey(repository.githubRepositoryId, seen.number);
    const live = await this.work.byOrigin(stackId, key);
    const starts = seen.open && previews?.create && !isWorkflowProposal(seen);
    if (!live && !starts && !(await this.rowFor(stackId, repository, seen))) {
      return;
    }
    const known = await this.rowOf(
      { id: stackId, previews },
      repository,
      seen,
      live,
    );
    const token = await lockRow(this.rows, known.id, HOLD_MS);
    if (!token) return;
    let row: Row = known;
    try {
      row = (await this.rows.findOne({ where: { id: known.id } })) ?? known;
      const same =
        !known.fresh &&
        row.open === seen.open &&
        row.headSha === seen.headSha &&
        (!seen.closedAt || isSameTime(row.closedAt, seen.closedAt));
      const facts = same
        ? seen
        : await this.pullRequests.find(
            repository.applicationIds[0],
            seen.number,
          );
      const stack = await this.now(stackId);
      if (!facts || !stack) return;
      try {
        await this.bring(row, stack, repository, facts);
      } catch (error) {
        if (error instanceof AskedMeanwhile) throw error;
        await this.stopped(row, error);
      }
      if (!facts.fork) await this.comments.say(stack, repository, row);
    } catch (error) {
      if (error instanceof AskedMeanwhile) return;
      await this.stopped(row, error);
    } finally {
      await unlockRow(this.rows, known.id, token);
    }
  }

  private now(id: string): Promise<StackEntity | null> {
    return this.stacks.findOne({ where: { id, deletedAt: IsNull() } });
  }

  private async isStillClosed(
    { applicationIds: [reader] }: PreviewedRepository,
    { number, closedAt }: PullRequestFacts,
  ): Promise<boolean> {
    const last = await this.pullRequests.find(reader, number);
    return !!last && !last.open && isSameTime(last.closedAt, closedAt);
  }

  /** Asked right before anything is made, changed or removed. Otherwise the next look goes by what is set now. */
  private async isStillSet({
    id,
    previews,
    forkPreviews = null,
  }: StackEntity): Promise<boolean> {
    const now = await this.now(id);
    return (
      !!now &&
      isDeepStrictEqual(now.previews, previews) &&
      isDeepStrictEqual(now.forkPreviews ?? null, forkPreviews)
    );
  }

  private async bring(
    row: Row,
    stack: StackEntity,
    repository: PreviewedRepository,
    facts: PullRequestFacts,
  ): Promise<void> {
    const { previews: settings } = stack;
    const live = await this.work.byOrigin(
      stack.id,
      previewKey(row.githubRepositoryId, row.number),
    );
    const { headSha } = facts;
    if (!facts.open) {
      const closedAt = facts.closedAt ?? row.closedAt ?? new Date();
      const due = live && goesAwayAt({ open: false, closedAt }, live, settings);
      let waits = !!live && waitOf(settings) > 0 && due > new Date();
      const goes = !!live && !!settings?.remove && !waits;
      // As they were read some time ago, and what is removed does not come back.
      if (goes && !(await this.isStillClosed(repository, facts))) return;
      if (goes) {
        if (!(await this.isStillSet(stack))) return;
        // One that has to wake for its last backup stays until it did.
        waits = !(await this.leaving.leave(live, due));
        if (!waits) await this.queue.now(live.id).catch(() => undefined);
      }
      const asked =
        waits && row.wantedAs === 'asked' && row.headSha === headSha;
      if (
        row.open ||
        row.headSha !== headSha ||
        (row.wantedAs && !asked) ||
        (goes && row.settledSha !== headSha) ||
        !isSameTime(row.closedAt, closedAt)
      ) {
        await this.write(row, {
          open: false,
          closedAt,
          headSha,
          // One that is reopened in time goes on from the commit it was left at.
          ...settledAt(waits ? row.settledSha : headSha),
          ...(asked
            ? {
                wantedAs: 'asked' as const,
                askedBy: row.askedBy,
                askedAt: row.askedAt,
              }
            : {}),
        });
      }
      return;
    }

    const reopened = !row.open;
    const moved = headSha !== row.headSha;
    if (reopened || moved) {
      await this.write(row, {
        open: true,
        closedAt: null,
        headSha,
        repositoryFullName: repository.repositoryFullName,
        work: null,
      });
    }
    if (reopened && !live) {
      const again = settings?.recreate && (row.instanceId || settings.create);
      await this.write(row, {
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
        await this.write(row, { ...settledAt(headSha), instanceId: live.id });
      }
    }
    // On data of the original only the commit a person asked for runs, and not one pushed after.
    const holdsOriginal = !!live?.realData;
    const wantedAs =
      holdsOriginal && moved
        ? null
        : wantedNow(row, settings, { live: !!live, moved });
    if (wantedAs !== row.wantedAs) await this.write(row, { wantedAs });
    const due = live
      ? row.settledSha !== headSha && (settings?.update || wantedAs)
      : !!wantedAs;
    if (!due) {
      if (!live && row.instanceId && row.settledSha !== headSha) {
        // Somebody removed it, or it ended, before this commit got there.
        await this.write(row, settledAt(headSha));
      } else if ((row.note || row.work) && row.settledSha !== headSha) {
        await this.write(row, { work: null });
      }
      return;
    }
    if (row.retryAt && row.retryAt > new Date()) return;
    if (facts.fork && !stack.forkPreviews) {
      await this.settle(row, forkRefused(row.number).message);
      return;
    }
    if (facts.fork) {
      const held = await this.heldBack(stack, live);
      if (held) {
        await this.write(row, { work: null, note: held, publicNote: IN_FLUI });
        return;
      }
    }
    if (holdsOriginal && wantedAs !== 'asked') {
      await this.write(row, {
        work: null,
        note: 'Its instance holds data of the original, so a new commit does not run there by itself. Look at the commit, then ask for the preview again to have it there.',
        publicNote: IN_FLUI,
      });
      return;
    }
    const sleeps = live?.state === StackInstanceState.ASLEEP;
    if (sleeps && (wantedAs !== 'asked' || failedToWake(live))) {
      await this.write(row, {
        work: null,
        publicNote:
          'The preview is asleep. It takes the last commit once somebody opens it.',
        note: 'Its instance is asleep. It takes the last commit once it is awake.',
      });
      return;
    }
    const rewrite = await this.rewriteOf(row, stack, repository, live);
    const startsOver =
      live?.state === StackInstanceState.NEEDS_CHECK &&
      isUnused(await this.states.dataOf(live.id), live.dataWanted);
    if (
      live?.state === StackInstanceState.NEEDS_CHECK &&
      !startsOver &&
      !rewrite.throwsAway
    ) {
      await this.write(row, {
        work: null,
        ...(rewrite.unknown
          ? { retryAt: new Date(Date.now() + LOOK_AGAIN_MS) }
          : {}),
        publicNote:
          'The data of its instance may be half changed, so somebody has to look at it in Flui first.',
        note: [
          rewrite.note,
          'The data of its instance may be half changed, so a new commit does not run there by itself. Look at it, then try the instance again and confirm that the data is good.',
        ]
          .filter(Boolean)
          .join(' '),
      });
      return;
    }

    const { by = null } = (facts.fork ? stack.forkPreviews : settings) ?? {};
    const actor = await this.people.find(
      wantedAs === 'asked' ? row.askedBy : by,
    );
    const clusterId = clusterFor(stack, facts);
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
    if (!may) {
      await this.write(row, {
        note: `Nothing is done for it: ${NOBODY}`,
        publicNote: IN_FLUI,
      });
      return;
    }
    if (sleeps) {
      await this.sleep.wakeUp(live);
      return;
    }
    if (facts.fork) {
      await this.places.assertApart(stack, live?.clusterId ?? clusterId);
    }
    if (!live && (!row.work || row.retryAt)) {
      const { blocked } = await this.admission.foresee({
        stackId: stack.id,
        clusterId,
        fork: facts.fork,
        expiresAt: await this.endOf(stack, facts.fork),
      });
      if (blocked.length) {
        await this.wait(
          row,
          blocked.map((b) => b.message).join(' '),
          publicly(blocked[0].code),
        );
        return;
      }
    }

    const labels = await this.labelsOf(stack.id, repository, live);
    if (row.work?.commit !== headSha) {
      const touched = await this.changed(row, labels, live);
      // Beside code of another repository nothing runs that the stack runs.
      const changed = facts.fork && touched.length ? labels : touched;
      if (!changed.length) {
        await this.settle(
          row,
          'It changes none of the applications of this stack that previews are set up for.',
        );
        return;
      }
      if (!live) {
        const { answers, declared, runs } = await this.copies.answersOf(
          at(headSha, changed),
        );
        await this.copies.rehearse(
          actor,
          placeOf(stack, clusterId),
          answers,
          facts.fork ? { declared, runs } : undefined,
        );
      }
      const builds = Object.fromEntries(
        changed.map((l) => [l.applicationId, null]),
      );
      await this.write(row, { work: { commit: headSha, builds } });
    }
    const built = await this.built(row, labels, headSha, facts.fork);
    if (!built) return;
    // One change at a time: what is being done ends first, and then only the last commit counts.
    if (live && isBeingMade(live.state)) return;
    const set = await this.copies.answersOf(at(headSha, built));
    const [{ applicationId }] = built;
    if (
      !(await this.builds.stands(
        { applicationId, commitSha: headSha, fork: facts.fork },
        row.number,
      ))
    ) {
      return;
    }
    if (!(await this.isStillSet(stack))) return;
    const versions = built.map((b) => b.version);
    if (live) {
      await this.instances.update(actor, live.projectId, live.id, versions, {
        startsOver,
        ...(rewrite.throwsAway ? { throwsAway: true } : {}),
      });
      const missing = await this.copies.missingIn(live.id, set.answers);
      await this.write(row, {
        ...settledAt(headSha),
        instanceId: live.id,
        note:
          [rewrite.note, ...set.notes, missing].filter(Boolean).join(' ') ||
          null,
      });
      return;
    }
    const fork = facts.fork
      ? { declared: set.declared, runs: set.runs }
      : undefined;
    if (fork) {
      const copy = await this.copies.rehearse(
        actor,
        placeOf(stack, clusterId),
        set.answers,
        fork,
      );
      set.notes.push(...goesWithout(copy));
    }
    const { instance, notes } = await this.make(actor, stack, row, clusterId, {
      versions,
      answers: set.answers,
      fork,
    });
    // One a person made meanwhile may be at another commit: the next look brings it here.
    const runs = commitOf(instance, row.number);
    await this.write(row, {
      ...settledAt(headSha),
      settledSha: runs,
      instanceId: instance.id,
      note: [...set.notes, ...notes].join(' ') || null,
    });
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

  private async make(
    actor: AuthenticatedUser,
    stack: StackEntity,
    row: Row,
    clusterId: string,
    copy: Pick<PreviewAnswers, 'answers'> & {
      versions: StackInstanceVersion[];
      fork?: ForkCopy;
    },
  ) {
    const expiresAt = await this.endOf(stack, !!copy.fork);
    return this.instances.create(actor, {
      projectId: stack.projectId,
      stackId: stack.id,
      clusterId,
      origin: {
        via: 'pull_request',
        pullRequest: {
          repository: row.repositoryFullName,
          number: row.number,
          ...(copy.fork ? { fork: true as const } : {}),
        },
      },
      originKey: previewKey(row.githubRepositoryId, row.number),
      ...copy,
      ...(expiresAt ? { expiresAt } : {}),
    });
  }

  /** What the settings of the previews say, and otherwise nothing: its stack or the limits do. */
  private async endOf(
    { previews, projectId }: StackEntity,
    fork: boolean,
  ): Promise<Date | undefined> {
    if (!previews?.hours) return undefined;
    const { maxHours } = await this.admission.limitsOf(
      this.rows.manager,
      projectId,
      fork,
    );
    return new Date(Date.now() + Math.min(previews.hours, maxHours) * HOUR);
  }

  /** Whether the data of an instance goes with the history its commits had, when the stack asks for that. */
  private async rewriteOf(
    { number, headSha }: Row,
    { previews }: StackEntity,
    { applicationIds: [applicationId] }: PreviewedRepository,
    live: StackInstanceEntity | null,
  ): Promise<{ throwsAway?: true; unknown?: true; note?: string }> {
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

  /** Those the pull request changes. One that follows it already goes on doing so: its folder may have been put back since. */
  private async changed(
    { number }: Row,
    labels: Label[],
    live: StackInstanceEntity | null,
  ): Promise<Label[]> {
    const touched = await this.pullRequests.touched(
      labels.map((l) => l.applicationId),
      number,
    );
    const follows = (live?.versions ?? [])
      .filter((v) => commitOf({ versions: [v] }, number))
      .map((v) => v.component);
    return labels.filter(
      (l) => touched.includes(l.applicationId) || follows.includes(l.component),
    );
  }

  /**
   * The versions of everything the pull request changes, at its last commit.
   * Null while they are being built, or once it is clear that they will not be.
   * What it does not change is not here, and keeps the version it has.
   */
  private async built(
    row: Row,
    labels: Label[],
    commit: string,
    fork: boolean,
  ): Promise<Array<Label & { version: StackInstanceVersion }> | null> {
    const builds = { ...row.work.builds };
    const ready: Array<Label & { version: StackInstanceVersion }> = [];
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
        await this.write(row, { work: { ...row.work, builds: { ...builds } } });
      }
      if (build.status === PreviewBuildStatus.FAILED) {
        const failed = `"${label.component}" could not be built from ${commit.slice(0, 7)}.`;
        const see = build.url ? ` See ${build.url}` : '';
        await this.settle(
          row,
          `${failed} ${build.error ?? ''}${see}`.trim(),
          `${quoted(label.component)} could not be built from ${commit.slice(0, 7)}.${see}`,
        );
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
    if (row.note || row.retryAt) await this.write(row, {});
    return ready.length && ready.length === wanted.length ? ready : null;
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
  private async labelsOf(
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

  /** What an error means for the pull request: nothing at all when GitHub did not answer. */
  private async stopped(row: Row, error: unknown): Promise<void> {
    if (error instanceof GithubUnansweredError) {
      await this.write(row, { note: error.message });
      return;
    }
    if (!(error instanceof HttpException)) {
      this.logger.warn(
        `Pull request #${row.number} of ${row.repositoryFullName}: ${describeError(error)}`,
      );
      await this.wait(
        row,
        'Something went wrong in Flui. It tries again soon.',
        IN_FLUI,
      );
      return;
    }
    const { code } = error.getResponse() as { code?: string };
    if (ASKS_GITHUB[code] && row.work) {
      await this.waitForGithub(row, error.message, code);
    } else if (error instanceof ForbiddenException || PASSES.has(code)) {
      await this.wait(row, error.message, publicly(code));
    } else {
      await this.settle(row, error.message, publicly(code));
    }
  }

  private wait(row: Row, note: string, publicNote: string): Promise<void> {
    return this.write(row, {
      note,
      publicNote,
      retryAt: new Date(Date.now() + LOOK_AGAIN_MS),
    });
  }

  /** Less and less often, since each look counts against what GitHub lets Flui ask for everything else. */
  private async waitForGithub(
    row: Row,
    note: string,
    code: string,
  ): Promise<void> {
    const { waitsSince = new Date().toISOString() } = row.work;
    const waited = Date.now() - new Date(waitsSince).getTime();
    if (code === PREVIEW_FORK_WAITING_CODE && waited >= LOOKS_FOR_MS) {
      await this.settle(
        row,
        `${note} Flui looked for a day and stopped. It starts again with a new commit, or when somebody asks for this pull request.`,
        publicly(code),
      );
      return;
    }
    const after = Math.min(lookAgainIn(waited), ASKS_GITHUB[code]);
    await this.write(row, {
      note,
      publicNote: publicly(code),
      retryAt: new Date(Date.now() + after),
      work: { ...row.work, waitsSince },
    });
  }

  /** Without a `publicNote` nothing of it is worth telling whoever reads the pull request. */
  private settle(
    row: Row,
    note: string,
    publicNote: string | null = null,
  ): Promise<void> {
    return this.write(row, { ...settledAt(row.headSha), note, publicNote });
  }

  /** What stood in the way is over, unless it is said again. */
  private async write(row: Row, facts: Partial<Row>): Promise<void> {
    const set = { note: null, publicNote: null, retryAt: null, ...facts };
    const { affected } = await this.rows.update(
      { id: row.id, askedAt: row.askedAt ?? IsNull() },
      set as never,
    );
    if (!affected) throw new AskedMeanwhile();
    Object.assign(row, set);
  }

  private rowFor(
    stackId: string,
    { githubRepositoryId }: PreviewedRepository,
    { number }: Pick<PullRequestFacts, 'number'>,
  ): Promise<Row | null> {
    return this.rows.findOne({
      where: { stackId, githubRepositoryId, number },
    });
  }

  private async rowOf(
    stack: Pick<StackEntity, 'id' | 'previews'>,
    repository: PreviewedRepository,
    facts: PullRequestFacts,
    live: StackInstanceEntity | null,
  ): Promise<Row & { fresh?: true }> {
    const known = await this.rowFor(stack.id, repository, facts);
    if (known) return known;
    const { since } = stack.previews ?? {};
    const before = !since || facts.openedAt < new Date(since);
    const settledSha = live
      ? commitOf(live, facts.number)
      : before
        ? facts.headSha
        : null;
    await this.rows
      .createQueryBuilder()
      .insert()
      .values({
        stackId: stack.id,
        githubRepositoryId: repository.githubRepositoryId,
        repositoryFullName: repository.repositoryFullName,
        number: facts.number,
        fork: facts.fork,
        open: facts.open,
        closedAt: facts.closedAt ?? null,
        headSha: facts.headSha,
        settledSha,
        instanceId: live?.id ?? null,
      })
      .orIgnore()
      .execute();
    return Object.assign(await this.rowFor(stack.id, repository, facts), {
      fresh: true as const,
    });
  }
}

const MOST_NAMED = 20;

/** In words, what the instance of a fork is made without. */
function goesWithout({
  needed,
  left,
}: Pick<CopyRemap, 'needed'> & { left: string[] }): string[] {
  const said = (names: string[]) =>
    names.length > MOST_NAMED
      ? `${names.slice(0, MOST_NAMED).join(', ')} and ${names.length - MOST_NAMED} more`
      : names.join(', ');
  return [
    ...(needed.length
      ? [
          `It goes without ${said(needed.map((n) => `${n.variable} of "${n.component}"`))}. The flui.yaml of the pull request can declare what it needs.`,
        ]
      : []),
    ...(left.length ? [`Not copied from the stack: ${said(left)}.`] : []),
  ];
}

const isBeingMade = (state: StackInstanceState): boolean =>
  state === StackInstanceState.REQUESTED ||
  state === StackInstanceState.PREPARING;

const isSameTime = (a?: Date | null, b?: Date | null): boolean =>
  (a?.getTime() ?? null) === (b?.getTime() ?? null);

const settledAt = (settledSha: string | null): Partial<Row> => ({
  settledSha,
  wantedAs: null,
  askedBy: null,
  askedAt: null,
  work: null,
});

const at = (commit: string, labels: Label[]) =>
  labels.map(({ applicationId, component }) => ({
    applicationId,
    component,
    commit,
  }));

const placeOf = (
  { id: stackId, projectId, slug }: StackEntity,
  clusterId: string,
) => ({ stackId, projectId, slug, clusterId });

/**
 * Why an instance is wanted for an open pull request, as the settings are now.
 * One that had an instance and has none any more gets another only for a commit
 * that came since: whoever removed it does not find it back.
 */
function wantedNow(
  { wantedAs, settledSha, headSha, instanceId }: Row,
  settings: StackEntity['previews'],
  { live, moved }: { live: boolean; moved: boolean },
): PreviewWantedAs | null {
  if (wantedAs === 'asked') return 'asked';
  if (live) return null;
  if (wantedAs === 'reopened' && settings?.recreate) return 'reopened';
  const starts = moved || wantedAs === 'opened' || !instanceId;
  return settings?.create && settledSha !== headSha && starts ? 'opened' : null;
}
