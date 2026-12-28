const RELEASE = 'ghcr.io/flui-cloud/workspace:1.0.0';

/** What that release was published as, for x86 and ARM. */
const DIGEST: string =
  'sha256:19cc3de3e2392b1635c8c96c5812c4e89a277218dc413de78894453ede733ef4';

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
