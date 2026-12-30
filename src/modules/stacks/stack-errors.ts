import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import {
  isInstanceNamespace,
  sameSpace,
} from './core/stack-instance-names.core';
import type { StackCloning } from './core/stack-cloning.core';

export const STACK_NAME_TAKEN_CODE = 'STACK_NAME_TAKEN';
export const STACK_NOT_SAVED_CODE = 'STACK_NOT_SAVED';
export const STACK_CHANGED_CODE = 'STACK_CHANGED';
export const STACK_COMPONENT_NAME_TAKEN_CODE = 'STACK_COMPONENT_NAME_TAKEN';
export const STACK_COMPONENT_IN_ANOTHER_STACK_CODE =
  'STACK_COMPONENT_IN_ANOTHER_STACK';
export const STACK_COMPONENT_ELSEWHERE_CODE = 'STACK_COMPONENT_ELSEWHERE';
export const STACK_COMPONENT_NOT_READY_CODE = 'STACK_COMPONENT_NOT_READY';
export const STACK_DEPENDENCY_IS_COMPONENT_CODE =
  'STACK_DEPENDENCY_IS_COMPONENT';
export const STACK_INSTANCE_LEAVING_CODE = 'STACK_INSTANCE_LEAVING';
export const STACK_INSTANCE_ELSEWHERE_CODE = 'STACK_INSTANCE_ELSEWHERE';
export const STACK_INSTANCE_COMPONENT_EXISTS_CODE =
  'STACK_INSTANCE_COMPONENT_EXISTS';
export const STACK_INSTANCE_BLOCK_HAS_DATA_CODE =
  'STACK_INSTANCE_BLOCK_HAS_DATA';
export const STACK_INSTANCE_BLOCK_LEAVING_CODE = 'STACK_INSTANCE_BLOCK_LEAVING';
export const STACK_INSTANCE_OTHER_REPOSITORY_CODE =
  'STACK_INSTANCE_OTHER_REPOSITORY';
export const STACK_INSTANCE_REPOSITORY_DISCONNECTED_CODE =
  'STACK_INSTANCE_REPOSITORY_DISCONNECTED';
export const STACK_INSTANCE_COMPONENT_MISSING_CODE =
  'STACK_INSTANCE_COMPONENT_MISSING';
export const STACK_INSTANCE_DEPENDENCY_CODE = 'STACK_INSTANCE_DEPENDENCY';
export const STACK_INSTANCE_LIMIT_CODE = 'STACK_INSTANCE_LIMIT';
export const STACK_INSTANCE_TOO_LARGE_CODE = 'STACK_INSTANCE_TOO_LARGE';
export const STACK_INSTANCE_TOO_LONG_CODE = 'STACK_INSTANCE_TOO_LONG';
export const STACK_INSTANCE_NO_ROOM_CODE = 'STACK_INSTANCE_NO_ROOM';
export const STACK_INSTANCE_CLUSTER_CODE = 'STACK_INSTANCE_CLUSTER';
export const STACK_INSTANCE_DISK_CODE = 'STACK_INSTANCE_DISK';
export const STACK_INSTANCE_GUEST_AREA_CODE = 'STACK_INSTANCE_GUEST_AREA';
export const STACK_INSTANCE_SPACE_NOT_READY_CODE =
  'STACK_INSTANCE_SPACE_NOT_READY';
export const STACK_INSTANCE_SHARED_CODE = 'STACK_INSTANCE_SHARED';
export const STACK_INSTANCE_NOT_ISOLATED_CODE = 'STACK_INSTANCE_NOT_ISOLATED';
export const STACK_INSTANCE_UDP_PORTS_CODE = 'STACK_INSTANCE_UDP_PORTS';
export const STACK_INSTANCE_BUSY_CODE = 'STACK_INSTANCE_BUSY';
export const STACK_PREVIEWS_REMOVE_MORE_CODE = 'STACK_PREVIEWS_REMOVE_MORE';
export const LAST_BACKUP_NOT_POSSIBLE_CODE = 'LAST_BACKUP_NOT_POSSIBLE';
export const STACK_INSTANCE_ASLEEP_CODE = 'STACK_INSTANCE_ASLEEP';
export const STACK_INSTANCE_NOT_READY_CODE = 'STACK_INSTANCE_NOT_READY';
/** Its data was never saved, or cannot be. */
export const STACK_INSTANCE_OF_FORK_CODE = 'STACK_INSTANCE_OF_FORK';
export const STACK_INSTANCE_NOTHING_SAVED_CODE = 'STACK_INSTANCE_NOTHING_SAVED';
export const STACK_INSTANCE_CANNOT_SAVE_CODE = 'STACK_INSTANCE_CANNOT_SAVE';
export const STACK_INSTANCE_NOT_BUILT_CODE = 'STACK_INSTANCE_NOT_BUILT';
export const STACK_INSTANCE_NEWER_COMMIT_CODE = 'STACK_INSTANCE_NEWER_COMMIT';
export const STACK_INSTANCE_DATA_UNCERTAIN_CODE =
  'STACK_INSTANCE_DATA_UNCERTAIN';
export const STACK_INSTANCE_REAL_DATA_CODE = 'STACK_INSTANCE_REAL_DATA';
export const STACK_INSTANCE_REAL_DATA_NOT_READY_CODE =
  'STACK_INSTANCE_REAL_DATA_NOT_READY';
export const STACK_INSTANCE_REAL_DATA_REMOVED_CODE =
  'STACK_INSTANCE_REAL_DATA_REMOVED';
/** The network asked for is not one it may have. */
export const STACK_INSTANCE_NETWORK_CODE = 'STACK_INSTANCE_NETWORK';
/** It may not be, or is, open to anybody. */
export const STACK_INSTANCE_OPEN_CODE = 'STACK_INSTANCE_OPEN';
export const IN_TEMPORARY_INSTANCE_CODE = 'IN_TEMPORARY_INSTANCE';

const WHERE_BUILT: Record<string, string> = {
  branch: 'that branch',
  tag: 'that tag',
  commit: 'the branch that has that commit',
};

/** A version is built on GitHub, by the workflow Flui put in the repository. */
export const notBuilt = (
  name: string,
  { from, ref }: { from: string; ref: string },
): ConflictException =>
  stackConflict(
    STACK_INSTANCE_NOT_BUILT_CODE,
    from === 'pull_request'
      ? `"${name}" has no finished build of pull request ${ref} at its last commit. Ask for a preview of that pull request: Flui builds it first, then makes the instance.`
      : `"${name}" has no finished build of ${ref}. On GitHub, run the Flui workflow of its repository on ${WHERE_BUILT[from] ?? 'that version'}, wait until its build is completed, then try again. A version that is already built works right away.`,
  );

export const STACK_CLONING_CODE = 'STACK_CLONING';
export const STACK_CHANGING_CODE = 'STACK_CHANGING';
export const STACK_COPY_REFUSED_CODE = 'STACK_COPY_REFUSED';

export const STACK_NOT_EXPORTABLE_CODE = 'STACK_NOT_EXPORTABLE';
export const STACK_IMPORT_BLOCKED_CODE = 'STACK_IMPORT_BLOCKED';
export const STACK_IMPORT_RUNNING_CODE = 'STACK_IMPORT_RUNNING';

export const stackConflict = (code: string, message: string) =>
  new ConflictException({ statusCode: 409, code, message });

export const stackNameTaken = (name: string) =>
  stackConflict(
    STACK_NAME_TAKEN_CODE,
    `This project already has a stack called "${name}". Choose another name.`,
  );

export const componentNameTaken = (name: string) =>
  stackConflict(
    STACK_COMPONENT_NAME_TAKEN_CODE,
    `The name "${name}" is used twice in this stack. Give each component and shared dependency its own name.`,
  );

export const stackCloning = (name: string) =>
  stackConflict(
    STACK_CLONING_CODE,
    `The stack "${name}" is still being made as a copy of another one. Wait until it is done, or give the copy up.`,
  );

/** Refused whole: a file that leaves a component out would import as another stack. */
export const cannotExport = (message: string) =>
  stackConflict(STACK_NOT_EXPORTABLE_CODE, message);

export const stackChanging = (names: string[]) =>
  stackConflict(
    STACK_CHANGING_CODE,
    `${names.map((n) => `"${n}"`).join(', ')} ${names.length === 1 ? 'is' : 'are'} being released right now. Try again when that is done.`,
  );

/** Says where, never what is written there. */
export const stackCopyRefused = (
  refused: Array<{ component: string; field: string | null; reason: string }>,
) =>
  stackConflict(
    STACK_COPY_REFUSED_CODE,
    `This stack cannot be copied as it is. ${refused
      .map(
        ({ component, field, reason }) =>
          `${component}${field ? `, ${field}` : ''}: ${reason}`,
      )
      .join(' ')}`,
  );

/** The same words whether it is missing, somewhere else or not the caller's to see. */
export const stackNotFound = () =>
  new NotFoundException('Stack not found in this project');

export const projectNotFound = (id: string) =>
  new NotFoundException(`Project ${id} not found`);

export const applicationNotInProject = (id: string) =>
  new NotFoundException(`Application ${id} not found in this project`);

export const instanceNotFound = () =>
  new NotFoundException('Temporary instance not found');

export const instanceLeaving = () =>
  stackConflict(
    STACK_INSTANCE_LEAVING_CODE,
    'This temporary instance is being removed, so nothing can be added to it.',
  );

/** Nothing of it runs, so nothing can be done to it. Its end and its removal are not refused. */
export const instanceAsleep = () =>
  stackConflict(
    STACK_INSTANCE_ASLEEP_CODE,
    'This temporary instance is asleep. Wake it first, then try again.',
  );

/**
 * Why the instance of a key that is taken is not given back to whoever asks
 * for it.
 */
export function notWhatIsAsked(
  { code, realData }: { code: string; realData?: object | null },
  withData: boolean,
): string | null {
  if (withData === !!realData) return null;
  return withData
    ? `There is an instance for this key already (${code}), made without the data of the original. Ask for the data in that one, or use another key.`
    : `There is an instance for this key already (${code}), made with the data of the original. Use that one on purpose, or use another key.`;
}

/** A pull request has one instance, whatever is in it. */
export function assertSameData(
  instance: { code: string; realData?: object | null },
  withData: boolean,
  via: string,
): void {
  const why = notWhatIsAsked(instance, withData);
  if (why && (withData || via !== 'pull_request')) {
    throw stackConflict(STACK_INSTANCE_REAL_DATA_CODE, why);
  }
}

/** What was copied of the original is as it is there, or half gone: nobody reads it, and nothing is started on it. */
export const cloneDataNotReady = () =>
  stackConflict(
    STACK_INSTANCE_REAL_DATA_NOT_READY_CODE,
    'This copy is being made with data of the original that is not prepared and checked yet, or is being removed. Until that is over nothing in it can be opened, started or changed. To stop it, give the copy up.',
  );

export const instanceDataNotReady = () =>
  stackConflict(
    STACK_INSTANCE_REAL_DATA_NOT_READY_CODE,
    'This temporary instance holds data of the original that is not prepared and checked yet, or is being removed. Until that is over nothing in it can be opened, started or changed.',
  );

export const cloneDataIsUnready = (name: string) =>
  stackConflict(
    STACK_CLONING_CODE,
    `The stack "${name}" may still hold data of the original that was never prepared and checked. Try the copy again, or give it up: its applications cannot be kept without it.`,
  );

export const instanceWaking = () =>
  stackConflict(
    STACK_INSTANCE_BUSY_CODE,
    'This temporary instance is waking up. Try again once it is ready.',
  );

export const dataAtWork = () =>
  stackConflict(
    STACK_INSTANCE_BUSY_CODE,
    'Flui is working on the data here, or stopped before that was over. Until it is over nothing here can be started, scaled, restarted or released, and scheduled jobs are held back: none can be added, changed or run. Everything starts again by itself once the data is whole. Look at the state of the data and try again then.',
  );

/** `until` is when it may be tried again, for what tries by itself. */
export const originalStopped = (until: string) =>
  new ConflictException({
    statusCode: 409,
    code: STACK_INSTANCE_BUSY_CODE,
    message:
      'This application is stopped for a few minutes while the last of its data is copied, so nothing else can begin on it now. It starts again by itself: try again then. To have it back at once, start it: the copy is then thrown away.',
    until,
  });

/** What failed is not run once more on the data while its correction waits. */
export const instanceNewerCommit = (number: number, commit: string) =>
  stackConflict(
    STACK_INSTANCE_NEWER_COMMIT_CODE,
    `Pull request #${number} has a newer commit, ${commit.slice(0, 7)}, which waits for somebody to look at this data. Trying again would run the one before it once more. Ask for the pull request again and say that the data is good: its last commit then runs on it. Or give this instance other versions yourself.`,
  );

export const instanceElsewhere = () =>
  stackConflict(
    STACK_INSTANCE_ELSEWHERE_CODE,
    'This temporary instance belongs to another project or runs on another cluster.',
  );

/** The space of an instance is closed before anything runs in it, or nothing runs. */
export const instanceSpaceNotReady = () =>
  stackConflict(
    STACK_INSTANCE_SPACE_NOT_READY_CODE,
    'The space of this temporary instance is not ready, so nothing was started in it.',
  );

/** Closing an instance to a server takes the server's address. */
export const instanceServerUnknown = (host: string) =>
  stackConflict(
    STACK_INSTANCE_SPACE_NOT_READY_CODE,
    `The address of the server ${host} could not be found, so nothing can keep this temporary instance away from it and nothing was started. Try again in a few minutes, or check the name of that server.`,
  );

export const instanceSharedRefusal = (service: string) =>
  stackConflict(
    STACK_INSTANCE_SHARED_CODE,
    `"${service}" cannot be shared with this temporary instance. Only a running application of a project on the same cluster can.`,
  );

export const instanceSharedElsewhere = (service: string) =>
  stackConflict(
    STACK_INSTANCE_SHARED_CODE,
    `"${service}" belongs to another project, so this temporary instance does not reach it.`,
  );

/** Asked only for code nobody vouched for. */
export const instanceNotIsolated = () =>
  stackConflict(
    STACK_INSTANCE_NOT_ISOLATED_CODE,
    'The servers of this cluster are not confirmed to keep applications on the same server apart over IPv6, so code that is not trusted does not run there. Turn on server isolation for the cluster, wait until every server reports it, then try again.',
  );

export const instanceOnIpv6 = () =>
  stackConflict(
    STACK_INSTANCE_CLUSTER_CODE,
    'The applications of this cluster have IPv6 addresses of their own, and there Flui cannot keep a temporary instance away from the rest. Choose another cluster.',
  );

export const instanceUdpPorts = (name: string) =>
  stackConflict(
    STACK_INSTANCE_UDP_PORTS_CODE,
    `"${name}" publishes a UDP port. A cluster has each of them only once, so a temporary instance cannot have it.`,
  );

export const instanceComponentExists = (name: string) =>
  stackConflict(
    STACK_INSTANCE_COMPONENT_EXISTS_CODE,
    `This temporary instance already has a component called "${name}".`,
  );

export const instanceBlockHasData = (name: string, reason?: string | null) =>
  stackConflict(
    STACK_INSTANCE_BLOCK_HAS_DATA_CODE,
    `"${name}" of this temporary instance stopped working${reason ? ` (${reason})` : ''}. It was running before and may hold data, so Flui does not replace it. Remove it if its data is not needed, then deploy again.`,
  );

export const instanceBlockLeaving = (name: string) =>
  stackConflict(
    STACK_INSTANCE_BLOCK_LEAVING_CODE,
    `The earlier "${name}" of this temporary instance is still being removed. Deploy again in a few minutes.`,
  );

export const instanceOtherRepository = (name: string, repository?: string) =>
  stackConflict(
    STACK_INSTANCE_OTHER_REPOSITORY_CODE,
    repository
      ? `"${name}" of this temporary instance is built from ${repository}, and cannot change repository.`
      : `"${name}" of this temporary instance is not built from a repository.`,
  );

export const instanceRepositoryDisconnected = (
  name: string,
  repository: string,
) =>
  stackConflict(
    STACK_INSTANCE_REPOSITORY_DISCONNECTED_CODE,
    `${repository} is no longer connected by the person who made "${name}", so it cannot be built. They have to connect it again.`,
  );

export const instanceMissingComponent = (by: string, name: string) =>
  stackConflict(
    STACK_INSTANCE_COMPONENT_MISSING_CODE,
    `"${by}" needs "${name}", which is not a component of this temporary instance. Add it to the stack, or to the dependencies the stack shares.`,
  );

export const instanceDependencyRefusal = (message: string) =>
  stackConflict(STACK_INSTANCE_DEPENDENCY_CODE, message);

/** A database or service is only used from the space it is in. */
export function assertSameSpace(
  block: { name: string; stackInstanceId?: string | null },
  user?: { stackInstanceId?: string | null },
): void {
  if (sameSpace(block, user)) return;
  throw new BadRequestException(
    user?.stackInstanceId
      ? `${block.name} is outside this temporary instance, which only uses databases and services of its own`
      : `${block.name} is part of a temporary instance and goes away with it, so nothing else can use it`,
  );
}

export const KEY_KEPT_FROM_ORIGINAL =
  'This key is limited to temporary instances, and this one holds, or is about to hold, a key of the original or data that no step is declared as anonymizing or that is not checked yet. The key can still read how it is, give it more time and remove it. A person has to ask for anything else.';

interface PartOfCopy {
  name?: string;
  stackInstanceId?: string | null;
  /** Where it is loaded, a permanent copy being made is told from a finished one. */
  stack?: { cloning?: Pick<StackCloning, 'realData'> | null } | null;
}

/** Until the copy is finished, its databases may hold what the original has as it is there. */
export const isBeingFilled = ({ stack }: PartOfCopy): boolean =>
  !!stack?.cloning?.realData;

/** What is done to an application one by one would outlive its instance, or escape what removes it. */
export function assertNotInInstance(
  app: PartOfCopy,
  what:
    | 'moved'
    | 'backed up'
    | 'filled from a backup'
    | 'filled from another database' = 'moved',
): void {
  if (isBeingFilled(app)) {
    throw stackConflict(
      STACK_INSTANCE_REAL_DATA_NOT_READY_CODE,
      `"${app.name}" is part of a copy that is still being made with data of the original. It can be ${what} once the copy is done.`,
    );
  }
  if (!app.stackInstanceId) return;
  throw stackConflict(
    IN_TEMPORARY_INSTANCE_CODE,
    `"${app.name}" is part of a temporary instance and cannot be ${what}.`,
  );
}

/** Flui publishes an instance itself, behind a sign-in and under names it can take away with it. */
export function assertMayChangeAddresses(app: {
  name?: string;
  stackInstanceId?: string | null;
}): void {
  if (!app.stackInstanceId) return;
  throw stackConflict(
    IN_TEMPORARY_INSTANCE_CODE,
    `"${app.name}" is part of a temporary instance. Flui gives it its addresses, always behind a sign-in unless it was made to be open to anybody, so they cannot be added, renamed, opened or removed one by one.`,
  );
}

/** The keys of a backup destination open every backup kept there, and an instance runs code nobody has reviewed. */
export function assertArchiveMayEnter(namespace: string): void {
  if (!isInstanceNamespace(namespace)) return;
  throw stackConflict(
    IN_TEMPORARY_INSTANCE_CODE,
    'Temporary instances have no backups, so the keys of a backup destination never go into one.',
  );
}
