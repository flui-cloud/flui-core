import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  PreviewGithubService,
  PreviewRepository,
} from '../../preview-builds/services/preview-github.service';
import {
  PreviewPullRequestsService,
  PreviewedRepository,
} from '../../preview-builds/services/preview-pull-requests.service';
import { describeError } from '../../shared/utils/error.util';
import { InstanceRoutesService } from '../addresses/instance-routes.service';
import { opensToAnybody } from '../core/instance-settings.core';
import { StackInstanceState } from '../core/stack-instance-state.core';
import {
  PreviewCommentState,
  StackPullRequestEntity,
} from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import { isUnused } from '../data/instance-data.core';
import { InstanceWorkRepository } from '../repositories/instance-work.repository';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { PreviewSaid, markOf, previewSaid } from './preview-comment.core';
import { previewKey } from './stack-previews.core';

/** How long Flui goes on trying to put right what it said where it no longer looks. */
const LAST_WORD_MS = 24 * 3_600_000;

const NOTHING_DOING = {
  note: null,
  publicNote: null,
  work: null,
  wantedAs: null,
} as const;

/**
 * The one comment Flui has on a pull request for a stack, and the status of its
 * commit. Only whoever holds the row writes there, so there are never two. What
 * goes wrong here never stands in the way of the instance.
 */
@Injectable()
export class PreviewCommentsService {
  private readonly logger = new Logger(PreviewCommentsService.name);

  constructor(
    @InjectRepository(StackPullRequestEntity)
    private readonly rows: Repository<StackPullRequestEntity>,
    private readonly work: InstanceWorkRepository,
    private readonly instances: StackInstancesRepository,
    private readonly routes: InstanceRoutesService,
    private readonly pullRequests: PreviewPullRequestsService,
    private readonly github: PreviewGithubService,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
  ) {}

  /**
   * Asks GitHub nothing when it says so already. With comments off, or without
   * a `repository` because previews are no longer set up there, nothing new is
   * told: only what is there already is kept from promising what is not so.
   */
  async say(
    stack: StackEntity,
    repository: PreviewedRepository | null,
    row: StackPullRequestEntity,
  ): Promise<void> {
    const speaks = !!repository && !!stack.previews?.comment;
    if (!speaks && !row.comment?.there && !row.comment?.due) return;
    try {
      const live = await this.work.byOrigin(
        stack.id,
        previewKey(row.githubRepositoryId, row.number),
      );
      if (!speaks && row.open && live) return;
      const addresses =
        live?.state === StackInstanceState.READY ||
        live?.state === StackInstanceState.ASLEEP
          ? ((await this.routes.published([live.id])).get(live.id) ?? [])
          : [];
      const unused =
        live?.state === StackInstanceState.NEEDS_CHECK &&
        isUnused(await this.instances.dataOf(live.id), live.dataWanted);
      const said = previewSaid(
        repository ? stack : { ...stack, previews: null },
        speaks ? row : { ...row, ...NOTHING_DOING },
        live && { ...live, unused, open: opensToAnybody(live) },
        addresses,
      );
      const before = row.comment;
      if (!before && said.quiet) return;
      const digest = createHash('sha256')
        .update(JSON.stringify([said, row.headSha]))
        .digest('hex');
      if (before?.said === digest) return;
      const where = await this.placeOf(stack, repository, row);
      if (!where) return this.forget(row);
      await this.write(row, where, said, {
        stackId: stack.id,
        digest,
        there: !!live,
        mayStart: speaks,
      });
    } catch (error) {
      // What was not written is written at the next look.
      this.logger.warn(
        `Comment on #${row.number} of ${row.repositoryFullName}: ${describeError(error)}`,
      );
      const { since = new Date().toISOString() } = row.comment ?? {};
      if (!speaks && Date.now() - Date.parse(since) > LAST_WORD_MS) {
        return this.forget(row);
      }
      await this.note(row, {
        id: null,
        refused: [],
        ...row.comment,
        said: null,
        due: true,
        since,
      });
    }
  }

  /** Nothing is written there any more, whatever it says. */
  async forget(row: StackPullRequestEntity): Promise<void> {
    const { there, due, since, ...comment } = row.comment;
    await this.note(row, comment);
  }

  private async placeOf(
    { id: stackId }: StackEntity,
    repository: PreviewedRepository | null,
    { githubRepositoryId }: StackPullRequestEntity,
  ): Promise<PreviewRepository | null> {
    if (repository) {
      return this.pullRequests.repositoryOf(repository.applicationIds[0]);
    }
    const apps = await this.applications.find({
      where: { stackId, stackInstanceId: IsNull(), deletedAt: IsNull() },
      select: { id: true },
    });
    return this.pullRequests.linkedRepository(
      apps.map((a) => a.id),
      githubRepositoryId,
    );
  }

  private async write(
    row: StackPullRequestEntity,
    repository: PreviewRepository,
    { body, status }: Pick<PreviewSaid, 'body' | 'status'>,
    {
      stackId,
      digest,
      there,
      mayStart,
    }: { stackId: string; digest: string; there: boolean; mayStart: boolean },
  ): Promise<void> {
    const refused: PreviewCommentState['refused'] = [];
    let { id = null, gone } = row.comment ?? {};
    if (!gone) {
      // One whose answer never came is there without Flui knowing.
      id ??= await this.github.commentWith(
        repository,
        row.number,
        markOf(stackId),
      );
      if (id) {
        const done = await this.github.changeComment(repository, id, body);
        if (done === 'gone') gone = true;
        if (done === 'refused') refused.push('comment');
      } else if (mayStart) {
        const made = await this.github.comment(repository, row.number, body);
        if (made === 'refused') refused.push('comment');
        else id = made;
      }
      await this.note(row, {
        id,
        said: null,
        due: true,
        ...(there ? { there } : {}),
        refused,
        ...(gone ? { gone } : {}),
      });
    }
    if (
      status &&
      (await this.github.setStatus(repository, row.headSha, status)) ===
        'refused'
    ) {
      refused.push('status');
    }
    await this.note(row, {
      id,
      said: digest,
      ...(there && !gone ? { there } : {}),
      refused,
      ...(gone ? { gone } : {}),
    });
  }

  private async note(
    row: StackPullRequestEntity,
    comment: PreviewCommentState,
  ): Promise<void> {
    await this.rows.update({ id: row.id }, { comment: comment as never });
    row.comment = comment;
  }
}
