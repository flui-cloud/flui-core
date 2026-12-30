import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { stillCarried } from '../../applications/utils/deploy-in-flight.util';
import { digestIn } from '../../applications/utils/image-digest.util';
import { LOST_OPERATION_MESSAGE } from '../../applications/utils/lost-operations.core';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationStep,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { FENCE_WAIT_NAME } from '../../infrastructure/shared/utils/fence-wait-problem.util';

export interface WantedImage {
  ref: string;
  digest: string;
}

/**
 * What a release that did not work did to the data its application uses. Only
 * `uncertain` is kept on the release: a container that has not started, or is
 * still starting (`going`), may be another thing at the next look.
 */
export interface DataMark {
  data?: 'untouched' | 'uncertain' | 'going';
  /** How many copies ran before Flui stopped it. */
  replicas?: number;
}

export type ReleaseStep =
  | { do: 'done' }
  | { do: 'wait' }
  | { do: 'release'; image: string }
  /** Whether it touched the data has to be found out first. */
  | { do: 'inspect'; release: InfrastructureOperationEntity }
  | { do: 'uncertain'; release: InfrastructureOperationEntity }
  | { do: 'failed'; reason: string };

export interface ReleaseFacts {
  app: Pick<ApplicationEntity, 'status' | 'desiredImageGeneration'>;
  /** Its last release, whatever became of it. */
  latest: InfrastructureOperationEntity | null;
  wanted: WantedImage;
  /** It has a volume, or reads something that has one. */
  usesData: boolean;
  /** Flui stopped it on purpose after its last release, which was over. */
  paused?: boolean;
  /** When this attempt began: a failure from before it is tried again. */
  since: Date;
  dataCheckedAt?: Date | null;
  now: Date;
}

const RUNS = new Set([ApplicationStatus.RUNNING, ApplicationStatus.STOPPED]);

const metadataOf = (op: InfrastructureOperationEntity) =>
  (op.metadata ?? {}) as { imageRef?: string; generation?: number } & DataMark;

/**
 * What to do next for one component, from what is recorded and nothing else:
 * that is how a run cut short anywhere goes on without doing a thing twice.
 */
export function nextStep(facts: ReleaseFacts): ReleaseStep {
  const { latest, wanted, usesData, now } = facts;
  const release = (image = wanted.ref): ReleaseStep => ({
    do: 'release',
    image,
  });
  if (!latest || facts.paused) return release();
  const { imageRef } = metadataOf(latest);
  const same = !!imageRef && digestIn(imageRef) === wanted.digest;
  const { status } = latest;

  const inFlight =
    status === OperationStatus.PENDING ||
    status === OperationStatus.IN_PROGRESS;
  if (inFlight && stillCarried(latest, now)) {
    // Data must not meet a second version while the first may be changing it.
    return same || usesData ? { do: 'wait' } : release();
  }
  if (inFlight || latest.errorMessage === LOST_OPERATION_MESSAGE) {
    // How it ended has to be known before another version meets the same data.
    return release(usesData && imageRef ? imageRef : wanted.ref);
  }
  const checked =
    !!facts.dataCheckedAt && latest.createdAt <= facts.dataCheckedAt;
  if (status === OperationStatus.COMPLETED) {
    return afterCompleted(facts, same, checked) ?? release();
  }

  return afterFailed(facts, same, checked) ?? release();
}

/** After a release that is closed as completed. Null when another one is needed. */
function afterCompleted(
  { app, latest, usesData, since }: ReleaseFacts,
  same: boolean,
  checked: boolean,
): ReleaseStep | null {
  const { data, generation } = metadataOf(latest);
  // A release overtaken before it began is closed as completed too.
  if (generation !== app.desiredImageGeneration) return null;
  if (usesData && data === 'uncertain') {
    return checked ? null : { do: 'uncertain', release: latest };
  }
  if (RUNS.has(app.status)) return same ? { do: 'done' } : null;
  if (same && app.status === ApplicationStatus.WAITING_FOR_ROOM) {
    return { do: 'wait' };
  }
  // One without room ends before its container starts: what that did is still to be seen.
  if (usesData && !checked && !data) return { do: 'inspect', release: latest };
  if (data === 'going') return { do: 'wait' };
  const again = checked || app.status === ApplicationStatus.FAILED;
  return !same || (again && latest.createdAt < since) ? null : { do: 'wait' };
}

/** After a release that did not work. Null when another one is needed. */
function afterFailed(
  { latest, usesData, since }: ReleaseFacts,
  same: boolean,
  checked: boolean,
): ReleaseStep | null {
  const { data } = metadataOf(latest);
  if (usesData && !checked && data !== 'untouched') {
    return { do: data ? 'uncertain' : 'inspect', release: latest };
  }
  if (!(same && latest.createdAt >= since)) return null;
  const why =
    latest.status === OperationStatus.CANCELLED
      ? 'Its release was stopped.'
      : 'It did not start.';
  return { do: 'failed', reason: latest.errorMessage ?? why };
}

const BEFORE_ANYTHING_RUNS = new Set<OperationStep | null | undefined>([
  null,
  undefined,
  OperationStep.APP_DEPLOY_INIT,
  OperationStep.APP_DEPLOY_GENERATE_MANIFESTS,
]);

interface ContainerStatus {
  name: string;
  ready?: boolean;
  restartCount?: number;
  state?: { running?: unknown; terminated?: { exitCode?: number } };
  lastState?: { terminated?: unknown };
}

interface Pod {
  spec?: { containers?: Array<{ name: string; image?: string }> };
  status?: {
    containerStatuses?: ContainerStatus[];
    initContainerStatuses?: ContainerStatus[];
  };
}

export const mayHaveRun = (release: InfrastructureOperationEntity): boolean =>
  !BEFORE_ANYTHING_RUNS.has(release.currentStep);

/** The containers of this image, and what runs before them in their pods: that may change the data too. */
function containersOf(pods: Pod[], imageRef: string) {
  const digest = digestIn(imageRef);
  const main: Array<ContainerStatus | undefined> = [];
  const before: ContainerStatus[] = [];
  for (const { spec, status } of pods) {
    const own = (spec?.containers ?? []).filter(
      ({ image }) =>
        !!image &&
        (image === imageRef || (!!digest && digestIn(image) === digest)),
    );
    if (!own.length) continue;
    for (const { name } of own) {
      main.push((status?.containerStatuses ?? []).find((s) => s.name === name));
    }
    before.push(
      ...(status?.initContainerStatuses ?? []).filter(
        (s) => s.name !== FENCE_WAIT_NAME,
      ),
    );
  }
  return { main, before };
}

const hasRun = (s?: ContainerStatus): boolean =>
  !!(
    s?.state?.running ||
    s?.state?.terminated ||
    s?.lastState?.terminated ||
    s?.restartCount
  );

/**
 * Only a container that is there and never started proves that nothing touched
 * the data. One that cannot be found proves nothing.
 */
export function neverStarted(pods: Pod[], imageRef: string): boolean {
  const { main, before } = containersOf(pods, imageRef);
  return main.length > 0 && ![...main, ...before].some(hasRun);
}

/** The same for a release that went through while its application does not run: it may still be starting. */
export function dataAfter(
  pods: Pod[],
  imageRef: string,
): NonNullable<DataMark['data']> {
  if (neverStarted(pods, imageRef)) return 'untouched';
  const { main, before } = containersOf(pods, imageRef);
  // One that is up got past its start, whatever another copy of it does.
  if (main.some((s) => s?.ready)) return 'going';
  const stopped = [
    ...main,
    // What runs before the others is meant to end, and to end well.
    ...before.filter((s) => s.state?.terminated?.exitCode !== 0),
  ].some((s) => hasRun(s) && !s.state?.running);
  return stopped ? 'uncertain' : 'going';
}
