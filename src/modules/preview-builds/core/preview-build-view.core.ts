import { pinnedTo } from '../../applications/utils/image-digest.util';
import type { PreviewBuildEntity } from '../entities/preview-build.entity';
import { PreviewBuildStatus as S } from './preview-build.core';

export interface PreviewBuildRequest {
  applicationId: string;
  from: 'branch' | 'commit' | 'pull_request';
  /** The name of the branch, the commit, or the number of the pull request. */
  ref: string;
  /** For a commit no branch ends with: one that has it, by name. The default branch when not said. */
  branch?: string;
  /**
   * Said only by who runs it as code nobody here answers for. Without it a
   * pull request of another repository is refused, whatever the stack allows.
   */
  mayBeFork?: true;
}

export interface PreviewBuild {
  /** Null when a release was already built from that commit, and serves. */
  id: string | null;
  applicationId: string;
  commitSha: string;
  pullRequest: number | null;
  /** Its code is from another repository. */
  fork: boolean;
  status: S;
  /** Set once it is ready. `ref` names the image by its content. */
  image: { ref: string; digest: string } | null;
  url: string | null;
  error: string | null;
}

/** One commit, and how it was asked for. */
export interface PreviewBuildTarget {
  commitSha: string;
  /** A branch it is on, when that is known. */
  branch: string | null;
  pullRequest: number | null;
  fork: boolean;
}

export const kindOf = ({ fork }: Pick<PreviewBuildEntity, 'fork'>) =>
  fork ? 'fork' : 'preview';

export const forkOf = ({
  pullRequest: number,
  commitSha: headSha,
}: Pick<PreviewBuildEntity, 'pullRequest' | 'commitSha'>) => ({
  number,
  headSha,
});

export function viewOf(build: PreviewBuildEntity): PreviewBuild {
  const ready = build.status === S.READY && build.imageRef && build.imageDigest;
  return {
    id: build.id,
    applicationId: build.applicationId,
    commitSha: build.commitSha,
    pullRequest: build.pullRequest,
    fork: build.fork,
    status: build.status,
    image: ready
      ? {
          ref: pinnedTo(build.imageRef, build.imageDigest),
          digest: build.imageDigest,
        }
      : null,
    url: build.runUrl,
    error: build.errorMessage,
  };
}
