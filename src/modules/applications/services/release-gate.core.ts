import { ConflictException } from '@nestjs/common';
import type { Actor } from '../../auth/utils/actor-context';
import { AppEventActor, AppEventActorType } from '../enums/app-event-type.enum';
import { ApplicationStatus } from '../enums/application-status.enum';

/**
 * Where a release comes from. `ci` finishes a build somebody asked Flui for;
 * `push` follows the branch with nobody asking.
 */
export type ReleaseOrigin = 'user' | 'agent' | 'ci' | 'push' | 'system';

export function originOf(actor: Actor | undefined): ReleaseOrigin {
  if (!actor) return 'system';
  return actor.kind === 'agent' ? 'agent' : 'user';
}

/** The person behind a release, when there is one to name. */
export function requesterOf(
  origin: ReleaseOrigin,
  userId?: string | null,
): string | undefined {
  return origin === 'user' || origin === 'agent'
    ? (userId ?? undefined)
    : undefined;
}

/** How the history names who a release belongs to. */
export function authorshipOf(release: {
  origin?: ReleaseOrigin;
  requestedBy?: string;
}): { actor: AppEventActor; deployedBy: string; origin: ReleaseOrigin } {
  const by = release.requestedBy;
  return {
    actor: by
      ? { type: AppEventActorType.USER, id: by }
      : { type: AppEventActorType.SYSTEM, id: 'system' },
    deployedBy: by ?? 'system',
    origin: release.origin ?? 'system',
  };
}

export const LEAVING_STATUSES = [
  ApplicationStatus.DELETING,
  ApplicationStatus.DELETED,
];

export function isLeaving(status: ApplicationStatus): boolean {
  return LEAVING_STATUSES.includes(status);
}

export function assertNotBeingDeleted(app: {
  name: string;
  status: ApplicationStatus;
}): void {
  if (!isLeaving(app.status)) return;
  throw new ConflictException({
    code: 'APP_BEING_DELETED',
    message: `${app.name} is being deleted, so nothing can be released on it.`,
  });
}

export type DeployType = 'initial' | 'update' | 'rollback';

export function deployTypeFor(status: ApplicationStatus): DeployType {
  return status === ApplicationStatus.PENDING ||
    status === ApplicationStatus.AWAITING_BUILD
    ? 'initial'
    : 'update';
}

export const STATUS_WHILE: Record<DeployType, ApplicationStatus> = {
  initial: ApplicationStatus.PROVISIONING,
  update: ApplicationStatus.UPDATING,
  rollback: ApplicationStatus.ROLLING_BACK,
};

/** A queued release is overtaken once a later one took a higher place. */
export function isOvertaken(
  generation: number | null | undefined,
  current: number | null | undefined,
): boolean {
  return generation != null && current != null && generation < current;
}

/** What a rollback leaves as it is today, in the words shown to whoever asks for one. */
export const ROLLBACK_KEEPS =
  'Configuration files, the start command, volumes, ports, automatic scaling and the health check stay as they are now: a rollback does not bring back their earlier version.';

const NEVER_LIVE: ReadonlySet<ApplicationStatus> = new Set([
  ApplicationStatus.PENDING,
  ApplicationStatus.AWAITING_BUILD,
  ApplicationStatus.PROVISIONING,
  ApplicationStatus.FAILED,
]);

/**
 * Whether nothing of this application has ever been released. The status is
 * only the second witness: a first release that ran out of time and came up
 * later is live with no date recorded.
 */
export function isFirstRelease(app: {
  status: ApplicationStatus;
  lastDeployedAt?: Date | null;
}): boolean {
  return !app.lastDeployedAt && NEVER_LIVE.has(app.status);
}

export interface FinishedBuild {
  runId: string;
  runNumber?: number | null;
  event?: string | null;
  refType?: string | null;
  headBranch?: string | null;
}

/** Whether `build` started before `other`. Run ids grow across a repository, run numbers only within one workflow file. */
export function isOlderBuild(
  build: { runId: string },
  other: { runId: string } | null,
): boolean {
  if (!other || !/^\d+$/.test(build.runId) || !/^\d+$/.test(other.runId)) {
    return false;
  }
  return BigInt(build.runId) < BigInt(other.runId);
}

/** Why a finished build must not release itself; null when it may. */
export function automaticReleaseRefusal(input: {
  app: {
    status: ApplicationStatus;
    lastDeployedAt?: Date | null;
    deployOnPush: boolean;
    stackInstanceId?: string | null;
  };
  /** This is the very build somebody asked for. */
  requested: boolean;
  build: FinishedBuild;
  branch: string;
  /** The most recent build of the branch already accepted. */
  newest: { runId: string; runNumber?: number | null } | null;
}): string | null {
  const { app, build, newest } = input;
  if (isLeaving(app.status)) return 'the application is being deleted';
  if (input.requested) return null;
  if (app.stackInstanceId) {
    return 'the application is part of a temporary instance, which runs the version it was asked for';
  }
  if (build.event?.startsWith('pull_request')) {
    return 'it was built for a pull request';
  }
  if (build.refType === 'tag') return 'it was built from a tag';
  if (build.headBranch && build.headBranch !== input.branch) {
    return `it was built from ${build.headBranch}, and the application follows ${input.branch}`;
  }
  if (isOlderBuild(build, newest)) {
    return `a more recent build was already accepted (${numbered(build)}, then ${numbered(newest!)})`;
  }
  if (isFirstRelease(app)) return null;
  if (app.status === ApplicationStatus.STOPPED) {
    return 'the application is stopped';
  }
  return app.deployOnPush ? null : 'automatic releases are off';
}

function numbered(build: { runId: string; runNumber?: number | null }): string {
  return build.runNumber ? `build #${build.runNumber}` : `run ${build.runId}`;
}
