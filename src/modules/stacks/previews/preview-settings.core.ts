import { BadRequestException, HttpException } from '@nestjs/common';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { CopyRemap } from '../core/copy-remap.core';
import { sharedThrough } from '../core/instance-settings.core';
import type { SetStackPreviewsDto } from '../dto/preview-settings.dto';
import type { PreviewPullRequestDto } from '../dto/stack-previews.dto';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import type { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { stackConflict } from '../stack-errors';
import { endsBy } from './preview-notes.core';
import {
  PREVIEWS_OFF,
  type StackPreviewSettings,
  commitOf,
  goesAwayAt,
  isOn,
  previewKey,
} from './stack-previews.core';

export const PREVIEWS_NOT_SET_UP_CODE = 'PREVIEWS_NOT_SET_UP';
export const PREVIEW_FORKS_ONE_REPOSITORY_CODE = 'PREVIEW_FORKS_ONE_REPOSITORY';
export const PREVIEWS_NEED_A_PERSON_CODE = 'PREVIEWS_NEED_A_PERSON';

/** An instance there is now, and what its previews go by. */
export type Live = Pick<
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

/** What a request asks for. Only what may stay as it is when left out is taken from `before`. */
export function settingsFrom(
  dto: SetStackPreviewsDto,
  before: StackPreviewSettings | null | undefined,
): StackPreviewSettings {
  const { removeAfterHours = before?.removeAfterHours } = dto;
  const next: StackPreviewSettings = {
    ...PREVIEWS_OFF,
    create: !!dto.create,
    update: !!dto.update,
    remove: !!dto.remove,
    recreate: !!dto.recreate,
    comment: !!dto.comment,
    hours: dto.hours ?? null,
    removeAfterHours: (dto.remove && removeAfterHours) || null,
    clusterId: dto.clusterId ?? null,
    ...(dto.onForcePush ? { onForcePush: dto.onForcePush } : {}),
  };
  if (dto.lastBackup && !isOn(next)) {
    throw new BadRequestException(
      '`lastBackup` is about the instances Flui removes by itself, so it goes with one of the switches turned on.',
    );
  }
  next.lastBackup = isOn(next) && (dto.lastBackup ?? !!before?.lastBackup);
  return next;
}

/** Pull requests get closed between the plan somebody agreed to and saving it. */
export const byPullRequest = ([, a]: [string, Live], [, b]: [string, Live]) => {
  const [one, other] = [a.origin?.pullRequest, b.origin?.pullRequest];
  return (
    (one?.repository ?? '').localeCompare(other?.repository ?? '') ||
    (one?.number ?? 0) - (other?.number ?? 0)
  );
};

export const keyOf = (r: StackPullRequestEntity) =>
  previewKey(r.githubRepositoryId, r.number);

export const notSetUp = () =>
  stackConflict(
    PREVIEWS_NOT_SET_UP_CODE,
    'No application of this stack has previews set up, so no pull request can be built. Name the ones to set up: Flui adds a workflow to their repositories.',
  );

export const forksNeedOneRepository = (
  repositories: string[],
  notSetUp: string[],
) =>
  stackConflict(
    PREVIEW_FORKS_ONE_REPOSITORY_CODE,
    `A pull request from a fork has to build every component of the stack that comes from a repository. ${
      repositories.length > 1
        ? `These come from ${repositories.length}: ${repositories.join(', ')}. Make a stack for each repository.`
        : `That is ${repositories[0]} here. Set up previews for ${notSetUp.join(', ')} too, or, when it comes from another repository, take it out into a stack of its own.`
    }`,
  );

export function named(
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

export const sharedOf = (copy: CopyRemap | null): string[] =>
  sharedThrough(copy?.shared ?? [], undefined);

export const switchesOf = ({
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

export const codeOf = (error: unknown): string | undefined =>
  error instanceof HttpException
    ? (error.getResponse() as { code?: string }).code
    : undefined;

export function pullRequestDto(
  row: StackPullRequestEntity,
  live: Live | null,
  settings: StackPreviewSettings | null,
  followed = true,
): PreviewPullRequestDto {
  const state = followed || !row.open ? stateOf(row, live) : 'not_followed';
  const ends = live ? ` ${endsBy(live.expiresAt)}` : '';
  return {
    repository: row.repositoryFullName,
    number: row.number,
    fork: row.fork,
    commit: row.headSha,
    state,
    note:
      state === 'not_followed'
        ? `Previews are not set up in ${row.repositoryFullName} any more, so Flui does not see its commits, nor when it is closed.${ends}`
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
