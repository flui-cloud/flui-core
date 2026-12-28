import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { LOST_OPERATION_MESSAGE } from '../../applications/utils/lost-operations.core';
import {
  OperationStatus,
  OperationStep,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import {
  ReleaseFacts,
  dataAfter,
  mayHaveRun,
  neverStarted,
  nextStep,
} from './release-step.core';

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 10, minute));
const image = (letter: string) => `shop:1@sha256:${letter.repeat(64)}`;
const wanted = { ref: image('b'), digest: `sha256:${'b'.repeat(64)}` };

const release = (more: object = {}, metadata: object = {}) =>
  ({
    status: OperationStatus.COMPLETED,
    createdAt: at(5),
    updatedAt: at(5),
    metadata: { imageRef: wanted.ref, generation: 3, ...metadata },
    ...more,
  }) as never;
const next = (latest: ReleaseFacts['latest'], more: object = {}) =>
  nextStep({
    app: { status: ApplicationStatus.RUNNING, desiredImageGeneration: 3 },
    latest,
    wanted,
    usesData: true,
    since: at(0),
    now: at(6),
    ...more,
  });
const FAILED = { status: OperationStatus.FAILED, errorMessage: 'exit 1' };

describe('what to do next for a component', () => {
  it('releases what was never released, and leaves alone what runs as wanted', () => {
    expect(next(null)).toEqual({ do: 'release', image: wanted.ref });
    expect(next(release())).toEqual({ do: 'done' });
    expect(next(release({}, { imageRef: image('a') }))).toMatchObject({
      do: 'release',
    });
  });

  it('does not take for done a release that was overtaken before it began', () => {
    expect(next(release({}, { generation: 2 }))).toMatchObject({
      do: 'release',
    });
  });

  it('starts over what the queue lost, with the version that was going when it uses data', () => {
    const lost = release(
      { ...FAILED, errorMessage: LOST_OPERATION_MESSAGE },
      { imageRef: image('a') },
    );
    expect(next(lost)).toEqual({ do: 'release', image: image('a') });
    expect(next(lost, { usesData: false })).toEqual({
      do: 'release',
      image: wanted.ref,
    });
    const silent = release({ status: OperationStatus.IN_PROGRESS });
    expect(next(silent)).toEqual({ do: 'wait' });
    expect(next(silent, { now: at(30) })).toMatchObject({ do: 'release' });
  });

  it('overtakes at once only what has no data', () => {
    const going = release(
      { status: OperationStatus.PENDING },
      { imageRef: image('a') },
    );
    expect(next(going)).toEqual({ do: 'wait' });
    expect(next(going, { usesData: false })).toMatchObject({ do: 'release' });
  });

  it('never releases over data that may be half changed, whatever version is wanted', () => {
    for (const ref of [wanted.ref, image('a')]) {
      for (const status of [
        OperationStatus.FAILED,
        OperationStatus.CANCELLED,
      ]) {
        const failed = (data?: string) =>
          release({ ...FAILED, status }, { imageRef: ref, data });
        const later = { since: at(9) };
        expect(next(failed(), later).do).toBe('inspect');
        expect(next(failed('uncertain'), later).do).toBe('uncertain');
        expect(next(failed('untouched'), later).do).toBe('release');
        const checked = { ...later, dataCheckedAt: at(8) };
        expect(next(failed('uncertain'), checked).do).toBe('release');
        const before = { ...later, dataCheckedAt: at(4) };
        expect(next(failed('uncertain'), before).do).toBe('uncertain');
      }
    }
  });

  it('fails once in an attempt, and is tried again in the next one', () => {
    const failed = release(FAILED, { data: 'untouched' });
    expect(next(failed)).toEqual({ do: 'failed', reason: 'exit 1' });
    expect(next(failed, { since: at(9) })).toMatchObject({ do: 'release' });
    const crashed = {
      app: { status: ApplicationStatus.FAILED, desiredImageGeneration: 3 },
    };
    const plain = { ...crashed, usesData: false };
    expect(next(release(), plain)).toEqual({ do: 'wait' });
    expect(next(release(), { ...plain, since: at(9) }).do).toBe('release');
  });

  it('looks at the data before anything else when what was released does not run', () => {
    const down = {
      app: { status: ApplicationStatus.DEGRADED, desiredImageGeneration: 3 },
      since: at(9),
    };
    const waiting = {
      app: {
        status: ApplicationStatus.WAITING_FOR_ROOM,
        desiredImageGeneration: 3,
      },
    };
    expect(next(release(), waiting)).toEqual({ do: 'wait' });
    for (const imageRef of [wanted.ref, image('a')]) {
      const after = (data?: string) => release({}, { imageRef, data });
      expect(next(after(), down).do).toBe('inspect');
      expect(next(after('going'), down).do).toBe('wait');
      expect(next(after('uncertain'), down).do).toBe('uncertain');
      const checked = { ...down, dataCheckedAt: at(8) };
      expect(next(after('uncertain'), checked).do).toBe('release');
      // Stopped by Flui because of that doubt, which is not the same as running.
      const stopped = {
        app: { status: ApplicationStatus.STOPPED, desiredImageGeneration: 3 },
      };
      expect(next(after('uncertain'), stopped).do).toBe('uncertain');
    }
    const never = (imageRef: string) =>
      next(release({}, { imageRef, data: 'untouched' }), down).do;
    expect(never(wanted.ref)).toBe('wait');
    expect(never(image('a'))).toBe('release');
  });
});

describe('whether a release touched the data', () => {
  const pod = (status: object, ref = wanted.ref) => ({
    spec: { containers: [{ name: 'main', image: ref }] },
    status: { containerStatuses: [{ name: 'main', ...status }] },
  });

  it('did not when nothing had been applied yet', () => {
    const at = (currentStep?: OperationStep) =>
      mayHaveRun(release({ currentStep }));
    expect(at()).toBe(false);
    expect(at(OperationStep.APP_DEPLOY_GENERATE_MANIFESTS)).toBe(false);
    expect(at(OperationStep.APP_DEPLOY_APPLY_MANIFESTS)).toBe(true);
  });

  it('did not when its container is there and never started, and only then', () => {
    const waiting = pod({ restartCount: 0, state: { waiting: {} } });
    expect(neverStarted([waiting], wanted.ref)).toBe(true);
    const ran = [
      pod({ state: { running: {} } }),
      pod({ state: { terminated: {} } }),
      pod({ state: { waiting: {} }, lastState: { terminated: {} } }),
      pod({ restartCount: 1, state: { waiting: {} } }),
    ];
    for (const one of ran) {
      expect(neverStarted([waiting, one], wanted.ref)).toBe(false);
    }
    expect(neverStarted([], wanted.ref)).toBe(false);
    // Another version beside it says nothing about this one.
    expect(neverStarted([pod({}, image('a'))], wanted.ref)).toBe(false);
  });

  it('may have by what runs before it, which is not only Flui waiting for the rules', () => {
    const waiting = pod({ restartCount: 0, state: { waiting: {} } });
    const behind = (name: string, status: object) => ({
      ...waiting,
      status: {
        ...waiting.status,
        initContainerStatuses: [{ name, ...status }],
      },
    });
    const ended = { state: { terminated: { exitCode: 0 } } };
    const wait = behind('flui-wait-for-isolation', ended);
    expect(neverStarted([wait], wanted.ref)).toBe(true);
    expect(neverStarted([behind('migrate', ended)], wanted.ref)).toBe(false);
    expect(dataAfter([behind('migrate', ended)], wanted.ref)).toBe('going');
    const failed = { state: { terminated: { exitCode: 1 } } };
    expect(dataAfter([behind('migrate', failed)], wanted.ref)).toBe(
      'uncertain',
    );
  });

  it('is doubted once its container stopped by itself, and not while another one is up', () => {
    const down = pod({ state: { waiting: {} }, lastState: { terminated: {} } });
    const up = pod({ ready: true, state: { running: {} } });
    expect(dataAfter([down], wanted.ref)).toBe('uncertain');
    expect(dataAfter([down, up], wanted.ref)).toBe('going');
    expect(dataAfter([pod({ state: { running: {} } })], wanted.ref)).toBe(
      'going',
    );
    expect(dataAfter([], wanted.ref)).toBe('going');
    expect(dataAfter([pod({ state: { waiting: {} } })], wanted.ref)).toBe(
      'untouched',
    );
  });
});
