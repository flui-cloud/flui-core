import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { PreviewBuildsService } from '../../preview-builds/services/preview-builds.service';
import type { ForkCopy } from '../core/fork-snapshot.core';
import { StackInstanceVersion } from '../entities/stack-instance.entity';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import { StackInstancesService } from '../executor/stack-instances.service';
import { StackInstanceAdmissionService } from '../services/stack-instance-admission.service';
import { CurrentStackService } from './current-stack.service';
import { PreviewAnswers, PreviewCopiesService } from './preview-copies.service';
import { HOUR, publicly } from './preview-stops.core';
import {
  BuiltPart,
  PullRequestBuildsService,
} from './pull-request-builds.service';
import {
  Label,
  Look,
  Row,
  at,
  goesWithout,
  isBeingMade,
  isVouched,
  placeOf,
  settledAt,
} from './pull-request-look.core';
import { PullRequestRowsService } from './pull-request-rows.service';
import { commitOf, previewKey } from './stack-previews.core';

/** What is done for the last commit of a pull request, and by whom. */
interface Giving {
  actor: AuthenticatedUser;
  clusterId: string;
  startsOver: boolean;
  throwsAway: boolean;
  note?: string;
}

/** Gives a pull request an instance at its last commit, or brings the one it has there. */
@Injectable()
export class PullRequestInstancesService {
  constructor(
    @InjectRepository(StackPullRequestEntity)
    private readonly pullRequests: Repository<StackPullRequestEntity>,
    private readonly rows: PullRequestRowsService,
    private readonly stacks: CurrentStackService,
    private readonly builds: PullRequestBuildsService,
    private readonly previewBuilds: PreviewBuildsService,
    private readonly copies: PreviewCopiesService,
    private readonly instances: StackInstancesService,
    private readonly admission: StackInstanceAdmissionService,
  ) {}

  /** One step each time: a build that is not over yet is looked at again by the next look. */
  async give(look: Look, how: Giving): Promise<void> {
    const { row, stack, repository, facts, live } = look;
    const { headSha } = facts;
    if (!(await this.hasRoom(look, how.clusterId))) return;
    const labels = await this.builds.labelsOf(stack.id, repository, live);
    if (
      row.work?.commit !== headSha &&
      !(await this.startBuilds(look, how, labels))
    ) {
      return;
    }
    const built = await this.builds.built(row, labels, headSha, facts.fork);
    if (!built) return;
    // One change at a time: what is being done ends first, and then only the last commit counts.
    if (live && isBeingMade(live.state)) return;
    await this.run(look, how, built);
  }

  private async hasRoom(
    { row, stack, facts, live }: Look,
    clusterId: string,
  ): Promise<boolean> {
    if (live || (row.work && !row.retryAt)) return true;
    const { blocked } = await this.admission.foresee({
      stackId: stack.id,
      clusterId,
      fork: facts.fork,
      expiresAt: await this.endOf(stack, facts.fork),
    });
    if (!blocked.length) return true;
    await this.rows.wait(
      row,
      blocked.map((b) => b.message).join(' '),
      publicly(blocked[0].code),
    );
    return false;
  }

  /** False when it changes nothing previews are set up for. */
  private async startBuilds(
    { row, stack, facts, live }: Look,
    { actor, clusterId }: Giving,
    labels: Label[],
  ): Promise<boolean> {
    const { headSha } = facts;
    const touched = await this.builds.changed(row, labels, live);
    // Beside code of another repository nothing runs that the stack runs.
    const changed = facts.fork && touched.length ? labels : touched;
    if (!changed.length) {
      await this.rows.settle(
        row,
        'It changes none of the applications of this stack that previews are set up for.',
      );
      return false;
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
    await this.rows.write(row, { work: { commit: headSha, builds } });
    return true;
  }

  private async run(
    { row, stack, facts, live }: Look,
    { actor, clusterId, startsOver, throwsAway, note }: Giving,
    built: BuiltPart[],
  ): Promise<void> {
    const { headSha } = facts;
    const set = await this.copies.answersOf(at(headSha, built));
    const [{ applicationId }] = built;
    if (
      !(await this.previewBuilds.stands(
        { applicationId, commitSha: headSha, fork: facts.fork },
        row.number,
      ))
    ) {
      return;
    }
    if (!(await this.stacks.isStillSet(stack))) return;
    const versions = built.map((b) => b.version);
    if (live) {
      await this.instances.update(actor, live.projectId, live.id, versions, {
        startsOver,
        ...(isVouched(row, live) ? { checkedAt: row.vouchedGeneration } : {}),
        ...(throwsAway ? { throwsAway: true } : {}),
      });
      const missing = await this.copies.missingIn(live.id, set.answers);
      await this.rows.write(row, {
        ...settledAt(headSha),
        instanceId: live.id,
        note: [note, ...set.notes, missing].filter(Boolean).join(' ') || null,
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
    await this.rows.write(row, {
      ...settledAt(headSha),
      settledSha: runs,
      instanceId: instance.id,
      note: [...set.notes, ...notes].join(' ') || null,
    });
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
      this.pullRequests.manager,
      projectId,
      fork,
    );
    return new Date(Date.now() + Math.min(previews.hours, maxHours) * HOUR);
  }
}
