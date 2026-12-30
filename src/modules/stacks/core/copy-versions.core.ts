/* eslint-disable sonarjs/function-return-type --
   What they return is one union, told apart by whoever reads it. */
import type { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { digestIn, pinnedTo } from '../../applications/utils/image-digest.util';
import { repositoryOf } from '../../../common/utils/image-repository';
import type { StackInstanceVersion } from '../entities/stack-instance.entity';
import type {
  CopyRefusal,
  SnapshotComponent,
  StackSnapshot,
} from './stack-snapshot.core';

/** What one component of the copy runs. */
export interface ChosenVersion {
  applicationId: string;
  component: string;
  from: 'current' | StackInstanceVersion['from'];
  /** As it was asked for; for the current one, its commit or tag. */
  ref: string;
  /** Null: it has to be built first. */
  image: { ref: string; digest: string } | null;
  /** The commit of a pull request, which no build of the stack has on record. */
  commit?: string;
}

/** A finished build, newest first in a list of them. */
export type KnownBuild = Pick<
  AppBuildEntity,
  'id' | 'applicationId' | 'commitSha' | 'imageRef' | 'imageDigest'
> &
  Partial<Pick<AppBuildEntity, 'branch' | 'refType'>>;

const COMMIT = /^[0-9a-f]{7,40}$/i;
const PULL_REQUEST = /^#?([1-9]\d{0,8})$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** The rules of git for the name of a branch, plus a length. */
export function isBranchName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    /^[\w./#+@=,()&!%-]+$/.test(name) &&
    !/^[-/.]|[/.]$|\.\.|\/\/|\/\.|@\{|\.lock(?:\/|$)/.test(name) &&
    name !== '@'
  );
}

type Outcome = ChosenVersion | string;

function current(component: SnapshotComponent): Outcome {
  const { ref, digest, commitSha } = component.image;
  if (!ref || !digest) {
    return 'Flui does not know exactly which image it runs, so it cannot be run again as it is. Release it again, or choose another version for it.';
  }
  return {
    ...of(component, 'current', commitSha ?? ref.split('@')[0]),
    image: { ref: pinnedTo(ref, digest), digest },
  };
}

const of = (
  component: SnapshotComponent,
  from: ChosenVersion['from'],
  ref: string,
) => ({
  applicationId: component.applicationId,
  component: component.label,
  from,
  ref,
});

const isBuilt = (component: SnapshotComponent): boolean =>
  (component.configuration as { sourceType?: string }).sourceType ===
  'git_build';

function commit(
  component: SnapshotComponent,
  ref: string,
  builds: KnownBuild[],
): Outcome {
  if (!COMMIT.test(ref)) return `"${ref}" is not a commit.`;
  const lower = ref.toLowerCase();
  const matching = builds.filter((b) =>
    b.commitSha?.toLowerCase().startsWith(lower),
  );
  if (new Set(matching.map((b) => b.commitSha)).size > 1) {
    return `More than one commit starts with "${ref}". Write more of it.`;
  }
  return {
    ...of(component, 'commit', matching[0]?.commitSha ?? lower),
    image: newestImage(matching),
  };
}

function newestImage(builds: KnownBuild[]): ChosenVersion['image'] {
  const ready = builds.find((b) => b.imageDigest && b.imageRef);
  return ready
    ? {
        ref: pinnedTo(ready.imageRef, ready.imageDigest),
        digest: ready.imageDigest,
      }
    : null;
}

function artifact(
  component: SnapshotComponent,
  ref: string,
  builds: KnownBuild[],
): Outcome {
  const digest = DIGEST.test(ref) ? ref : digestIn(ref);
  if (!digest) {
    return 'An image has to be given by its digest, "sha256:…": a tag can move.';
  }
  const own = component.image.ref;
  const build = builds.find((b) => b.imageDigest === digest && b.imageRef);
  const known = build?.imageRef ?? own;
  const elsewhere =
    ref !== digest &&
    ![own, build?.imageRef].some(
      (image) => image && repositoryOf(image) === repositoryOf(ref),
    );
  if (!known || elsewhere) {
    return 'That image is not one of this component. Choose one of its own versions.';
  }
  const pinned = build
    ? pinnedTo(build.imageRef, digest)
    : `${withoutTag(own)}@${digest}`;
  return {
    ...of(component, 'artifact', digest),
    image: { ref: pinned, digest },
  };
}

function withoutTag(ref: string): string {
  const name = ref.split('@')[0];
  const colon = name.lastIndexOf(':');
  return colon > name.lastIndexOf('/') ? name.slice(0, colon) : name;
}

function chosen(
  component: SnapshotComponent,
  { from, ref, image, commit: builtFrom }: StackInstanceVersion,
  builds: KnownBuild[],
): Outcome {
  if (image) {
    return {
      ...of(component, from, ref),
      image,
      ...(from === 'pull_request' && builtFrom ? { commit: builtFrom } : {}),
    };
  }
  if (component.install) {
    return 'It comes from the catalog, and a copy runs the same version of it.';
  }
  if (from === 'artifact') return artifact(component, ref, builds);
  if (!isBuilt(component)) {
    return 'It is not built from a repository. Choose an image by its digest.';
  }
  if (from === 'commit') return commit(component, ref, builds);
  if (from === 'branch' || from === 'tag') {
    // Git holds both to the same rules.
    if (!isBranchName(ref)) return `That is not the name of a ${from}.`;
    return {
      ...of(component, from, ref),
      image: newestImage(
        builds.filter(
          (b) => b.branch === ref && (b.refType === 'tag') === (from === 'tag'),
        ),
      ),
    };
  }
  const number = PULL_REQUEST.exec(ref)?.[1];
  return number
    ? { ...of(component, 'pull_request', number), image: null }
    : 'A pull request is given by its number.';
}

/** One version for each component: the one asked for, or the one running now. */
export function chooseVersions(
  snapshot: StackSnapshot,
  asked: StackInstanceVersion[],
  builds: KnownBuild[] = [],
): { versions: ChosenVersion[]; refused: CopyRefusal[] } {
  const refused: CopyRefusal[] = [];
  const refuse = (component: string, reason: string) =>
    refused.push({ component, field: 'version', reason });
  const answers = new Map<SnapshotComponent, StackInstanceVersion>();
  for (const version of asked) {
    const component = snapshot.components.find(
      (c) => c.label === version.component || c.name === version.component,
    );
    if (!component) {
      if (!snapshot.refused.some((r) => r.component === version.component)) {
        refuse(version.component, 'The stack has no component with this name.');
      }
    } else if (answers.has(component)) {
      refuse(component.label, 'It is given two versions. Choose one.');
    } else {
      answers.set(component, version);
    }
  }
  const versions = snapshot.components.flatMap((component) => {
    const answer = answers.get(component);
    const outcome = answer
      ? chosen(
          component,
          answer,
          builds.filter((b) => b.applicationId === component.applicationId),
        )
      : current(component);
    if (typeof outcome !== 'string') return [outcome];
    refuse(component.label, outcome);
    return [];
  });
  return { versions, refused };
}
