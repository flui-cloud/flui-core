const RELEASE = 'ghcr.io/flui-cloud/workspace:1.0.0';

/** Written here once that release is published; until then there is none to run. */
const DIGEST = '';

/**
 * The environment of a personal Workspace (images/workspace), pinned by digest.
 * Null where no published image is known: Workspaces are then not offered,
 * rather than started from a tag that anybody could move.
 */
export function workspaceImage(env = process.env): string | null {
  return (
    env.WORKSPACE_IMAGE?.trim() || (DIGEST ? `${RELEASE}@${DIGEST}` : null)
  );
}
