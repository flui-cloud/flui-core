import {
  PREVIEW_FORK_WAITING_CODE,
  PREVIEW_WORKFLOW_MISSING_CODE,
} from '../../preview-builds/preview-errors';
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
  STACK_INSTANCE_NOT_ISOLATED_CODE,
  STACK_INSTANCE_NO_ROOM_CODE,
  STACK_INSTANCE_TOO_LARGE_CODE,
} from '../stack-errors';

export const HOUR = 3_600_000;
export const LOOK_AGAIN_MS = 5 * 60_000;
/** What passes without anybody touching the pull request: looked at again, and never by trying. */
export const PASSES = new Set([
  STACK_INSTANCE_LIMIT_CODE,
  STACK_INSTANCE_NO_ROOM_CODE,
  STACK_INSTANCE_CLUSTER_CODE,
  STACK_INSTANCE_NOT_ISOLATED_CODE,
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
export const ASKS_GITHUB: Record<string, number> = {
  [PREVIEW_WORKFLOW_MISSING_CODE]: HOUR,
  [PREVIEW_FORK_WAITING_CODE]: 6 * HOUR,
};
/** How long Flui goes on looking for what somebody else's repository has to do. */
export const LOOKS_FOR_MS = 24 * HOUR;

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
/** Also how a commit that waits for nothing else is told from any other that waits. */
export const DATA_IN_DOUBT =
  'The data of its instance may be half changed, so somebody has to look at it in Flui first.';
export const IN_FLUI = 'The reason is in Flui.';
export const publicly = (code: string | undefined): string =>
  PUBLIC_REASONS[code] ?? IN_FLUI;
