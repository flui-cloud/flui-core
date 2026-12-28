import type { StackSnapshot } from '../core/stack-snapshot.core';
import { StackInstanceState } from '../core/stack-instance-state.core';
import {
  StackInstanceEntity,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import {
  STACK_INSTANCE_DATA_UNCERTAIN_CODE,
  STACK_INSTANCE_OF_FORK_CODE,
  notBuilt,
  instanceAsleep,
  instanceWaking,
  stackConflict,
} from '../stack-errors';
import { isWaking } from '../sleep/instance-sleep.core';

export function assertAwake(instance: StackInstanceEntity): void {
  if (instance.state === StackInstanceState.ASLEEP) throw instanceAsleep();
  if (isWaking(instance)) throw instanceWaking();
}

/** One that runs code of another repository never runs anything built for the stack beside it. */
export function assertSamePullRequest(
  { origin }: StackInstanceEntity,
  versions: StackInstanceVersion[],
): void {
  const { fork, number, repository } = origin?.pullRequest ?? {};
  if (!fork) return;
  const same = (v: StackInstanceVersion) =>
    v.from === 'pull_request' &&
    v.ref === String(number) &&
    v.commit &&
    v.image;
  if (versions.every(same)) return;
  throw stackConflict(
    STACK_INSTANCE_OF_FORK_CODE,
    `This temporary instance runs pull request #${number} of ${repository}, whose code is of another repository. It only takes new commits of that pull request.`,
  );
}

export const isStopped = (state: StackInstanceState): boolean =>
  state === StackInstanceState.NEEDS_CHECK ||
  state === StackInstanceState.FAILED;

/**
 * Which image a version is, is for Flui to say and never for whoever asks. That
 * of a pull request comes with the commit Flui built it from.
 */
export const asAsked = ({
  component,
  from,
  ref,
  commit,
  image,
}: StackInstanceVersion): StackInstanceVersion => ({
  component,
  from,
  ref,
  ...(from === 'pull_request' && commit && image ? { image } : {}),
});

export function pinned(
  asked: StackInstanceVersion[],
  snapshot: StackSnapshot,
  components: Array<{
    version: {
      applicationId: string;
      ref: string;
      image: StackInstanceVersion['image'] | null;
    } | null;
  }>,
): StackInstanceVersion[] {
  return asked.map((version) => {
    const { applicationId, label } = snapshot.components.find(
      (c) => c.label === version.component || c.name === version.component,
    );
    const found = components.find(
      (c) => c.version?.applicationId === applicationId,
    ).version;
    if (!found.image) {
      throw notBuilt(label, version);
    }
    return {
      component: label,
      from: version.from,
      ref: found.ref,
      ...(version.commit ? { commit: version.commit } : {}),
      image: found.image,
    };
  });
}

export const dataUncertain = ({ lastError }: StackInstanceEntity) =>
  stackConflict(
    STACK_INSTANCE_DATA_UNCERTAIN_CODE,
    lastError ??
      'The data of this temporary instance may be half changed. Look at it, then try again and confirm that it is good.',
  );
