import type { PullRequestFacts } from '../../preview-builds/core/preview-build.core';
import type { PreviewedRepository } from '../../preview-builds/services/preview-pull-requests.service';
import type { CopyRemap } from '../core/copy-remap.core';
import { StackInstanceState } from '../core/stack-instance-state.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import type {
  PreviewWantedAs,
  StackPullRequestEntity,
} from '../entities/stack-pull-request.entity';
import type { StackEntity } from '../entities/stack.entity';

export type Row = StackPullRequestEntity;
export type Label = { applicationId: string; component: string };

/** One look at one pull request, with all that was read for it. */
export interface Look {
  row: Row;
  stack: StackEntity;
  repository: PreviewedRepository;
  facts: PullRequestFacts;
  live: StackInstanceEntity | null;
}

const MOST_NAMED = 20;

/** In words, what the instance of a fork is made without. */
export function goesWithout({
  needed,
  left,
}: Pick<CopyRemap, 'needed'> & { left: string[] }): string[] {
  const said = (names: string[]) =>
    names.length > MOST_NAMED
      ? `${names.slice(0, MOST_NAMED).join(', ')} and ${names.length - MOST_NAMED} more`
      : names.join(', ');
  const without = needed.map((n) => `${n.variable} of "${n.component}"`);
  return [
    ...(needed.length
      ? [
          `It goes without ${said(without)}. The flui.yaml of the pull request can declare what it needs.`,
        ]
      : []),
    ...(left.length ? [`Not copied from the stack: ${said(left)}.`] : []),
  ];
}

export const isBeingMade = (state: StackInstanceState): boolean =>
  state === StackInstanceState.REQUESTED ||
  state === StackInstanceState.PREPARING;

export const isSameTime = (a?: Date | null, b?: Date | null): boolean =>
  (a?.getTime() ?? null) === (b?.getTime() ?? null);

/** Whether whoever asked for it said that the data is good, as it is now. */
export const isVouched = (
  { wantedAs, vouchedGeneration }: Row,
  live: StackInstanceEntity | null,
): boolean =>
  wantedAs === 'asked' &&
  live?.state === StackInstanceState.NEEDS_CHECK &&
  live.generation === vouchedGeneration;

/**
 * Whether its last commit still has to get to the instance it has. On data of
 * the original none does by itself, so none waits until a person asks.
 */
export const isCommitDue = (
  { open, headSha, settledSha, wantedAs }: Row,
  settings: StackEntity['previews'] | undefined,
  { realData }: StackInstanceEntity,
): boolean =>
  open &&
  settledSha !== headSha &&
  (wantedAs === 'asked' || (!!settings?.update && !realData));

export const settledAt = (settledSha: string | null): Partial<Row> => ({
  settledSha,
  wantedAs: null,
  askedBy: null,
  askedAt: null,
  vouchedGeneration: null,
  work: null,
});

export const at = (commit: string, labels: Label[]) =>
  labels.map(({ applicationId, component }) => ({
    applicationId,
    component,
    commit,
  }));

export const placeOf = (
  { id: stackId, projectId, slug }: StackEntity,
  clusterId: string,
) => ({ stackId, projectId, slug, clusterId });

/**
 * Why an instance is wanted for an open pull request, as the settings are now.
 * One that had an instance and has none any more gets another only for a commit
 * that came since: whoever removed it does not find it back.
 */
export function wantedNow(
  { wantedAs, settledSha, headSha, instanceId }: Row,
  settings: StackEntity['previews'],
  { live, moved }: { live: boolean; moved: boolean },
): PreviewWantedAs | null {
  if (wantedAs === 'asked') return 'asked';
  if (live) return null;
  if (wantedAs === 'reopened' && settings?.recreate) return 'reopened';
  const starts = moved || wantedAs === 'opened' || !instanceId;
  return settings?.create && settledSha !== headSha && starts ? 'opened' : null;
}
