import { StackInstanceState } from '../../stacks/core/stack-instance-state.core';
import type { ApplicationEntity } from '../entities/application.entity';
import type { PromotionRefusal } from './promotion.core';

/** A version tried in a temporary instance of the stack it would be released on. */
export interface ReleaseCandidate {
  /** Of the instance. */
  code: string;
  title: string;
  state: StackInstanceState;
  /** The destination is a component of the stack the instance is a copy of. */
  sameStack: boolean;
  /** It is what the instance runs now, and not one it ran before. */
  inUse: boolean;
  fromPullRequest: boolean;
  /** The destination built this image itself, or ran it already. */
  ownBuild: boolean;
  /** Tried together with it, and different from what their permanent applications run. */
  others: Array<{ from: ApplicationEntity; to: ApplicationEntity }>;
}

const TRIED = new Set<StackInstanceState>([
  StackInstanceState.READY,
  StackInstanceState.ASLEEP,
]);

export function candidateRefusals(
  { title, state, sameStack, inUse, fromPullRequest }: ReleaseCandidate,
  source: string,
  target: string,
): PromotionRefusal[] {
  const found: PromotionRefusal[] = [];
  const refuse = (when: boolean, code: string, message: string) =>
    when && found.push({ code, message });
  refuse(
    !sameStack,
    'ANOTHER_STACK',
    `${source} is part of the temporary instance ${title}, and its versions can only be released on the applications of the stack it is a copy of. ${target} is not one of them.`,
  );
  refuse(
    fromPullRequest,
    'FROM_PULL_REQUEST',
    `This version of ${source} was built for a pull request, and after the merge the code may differ: build and try the branch it was merged into, then release that one.`,
  );
  refuse(
    !TRIED.has(state),
    'INSTANCE_NOT_READY',
    `The temporary instance ${title} is not ready, so this version was not tried in it. Wait until it is, or look at what stopped it.`,
  );
  refuse(
    !inUse,
    'NOT_THE_TRIED_VERSION',
    `Only the version ${title} runs now can be released from it, and this is an earlier one of ${source}.`,
  );
  return found;
}

/** One component at a time leaves the stack between two versions until the others follow: said, never assumed. */
export function othersToRelease(
  { title, others }: ReleaseCandidate,
  target: string,
): string | null {
  if (!others.length) return null;
  const names = others.map(({ to }) => to.name).join(', ');
  return `${title} was tried with other versions of ${names} than the ones that run now. This releases ${target} only: release them too, or they will run together as they were never tried.`;
}
