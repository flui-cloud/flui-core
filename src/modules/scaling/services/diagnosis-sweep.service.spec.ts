jest.mock('@kubernetes/client-node', () => ({}));

import type * as k8s from '@kubernetes/client-node';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { CrashCategory } from '../enums/crash-category.enum';
import { DiagnosisSweepService } from './diagnosis-sweep.service';
import { DiagnosticEngineService } from './diagnostic-engine.service';
import { NO_ENDPOINT_PATTERN_KEY, recovered } from './recovery.core';

const NOW = new Date('2026-12-29T20:00:00Z');
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);

const pod = (
  readyFor: number | null,
  over: { phase?: string; scheduled?: boolean; bornAgo?: number } = {},
): k8s.V1Pod =>
  ({
    metadata: { name: 'web-1', creationTimestamp: ago(over.bornAgo ?? 3600) },
    spec: { containers: [{ name: 'web' }] },
    status: {
      phase: over.phase ?? 'Running',
      conditions: [
        {
          type: 'PodScheduled',
          status: over.scheduled === false ? 'False' : 'True',
        },
        {
          type: 'Ready',
          status: readyFor === null ? 'False' : 'True',
          lastTransitionTime: ago(readyFor ?? 0),
        },
      ],
    },
  }) as unknown as k8s.V1Pod;

const diagnosis = (over: Record<string, unknown> = {}) =>
  ({
    id: 'd1',
    applicationId: 'a1',
    containerName: 'web',
    category: CrashCategory.CRASH_LOOP,
    patternMatchedKey: null,
    ...over,
  }) as never;

const noRoom = diagnosis({
  id: 'd2',
  containerName: null,
  category: CrashCategory.UNSCHEDULABLE,
});

describe('when a diagnosis is over', () => {
  const at = NOW.getTime();

  it('waits until every copy has been ready for a while', () => {
    expect(recovered(diagnosis(), [pod(100)], at)).toBe(true);
    expect(recovered(diagnosis(), [pod(30)], at)).toBe(false);
    expect(recovered(diagnosis(), [pod(100), pod(null)], at)).toBe(false);
  });

  it('closes a wait for room as soon as every copy has a place', () => {
    expect(recovered(noRoom, [pod(null)], at)).toBe(true);
    expect(recovered(noRoom, [pod(null, { scheduled: false })], at)).toBe(
      false,
    );
  });

  it('looks past copies that ended, and says nothing without a live one', () => {
    expect(
      recovered(diagnosis(), [pod(null, { phase: 'Failed' }), pod(100)], at),
    ).toBe(true);
    expect(recovered(diagnosis(), [], at)).toBe(false);
  });

  it('leaves a missing address to whoever gives it one', () => {
    const missing = diagnosis({
      containerName: null,
      patternMatchedKey: NO_ENDPOINT_PATTERN_KEY,
    });
    expect(recovered(missing, [pod(100)], at)).toBe(false);
  });
});

describe('the sweep', () => {
  const build = (over: {
    status?: ApplicationStatus;
    open?: unknown[];
    pods?: k8s.V1Pod[] | Error;
    found?: unknown;
    closedAt?: Date;
    engine?: unknown;
  }) => {
    const diagnoses = {
      findOpen: jest.fn().mockResolvedValue(over.open ?? []),
      resolveAll: jest.fn(),
      closedByPersonAt: jest.fn().mockResolvedValue(over.closedAt ?? null),
      create: jest.fn((d) => Promise.resolve({ id: 'new', ...d })),
    };
    const engine = { analyze: jest.fn().mockResolvedValue(over.found ?? null) };
    const events = {
      emitCrashResolved: jest.fn(),
      emitCrashDiagnosis: jest.fn(),
    };
    const app = {
      id: 'a1',
      slug: 'web',
      clusterId: 'c1',
      k8sNamespace: 'ns',
      status: over.status ?? ApplicationStatus.RUNNING,
    };
    const { pods = [pod(100)] } = over;
    const service = new DiagnosisSweepService(
      { find: jest.fn().mockResolvedValue([app]) } as never,
      {
        find: jest
          .fn()
          .mockResolvedValue([{ id: 'c1', kubeconfigEncrypted: 'x' }]),
      } as never,
      diagnoses as never,
      {
        listPodsByLabel: jest.fn(() =>
          pods instanceof Error ? Promise.reject(pods) : Promise.resolve(pods),
        ),
      } as never,
      { decrypt: () => 'kubeconfig' } as never,
      (over.engine ?? engine) as never,
      events as never,
    );
    return { service, diagnoses, engine, events };
  };

  const crash = {
    podName: 'web-1',
    containerName: 'web',
    category: CrashCategory.CRASH_LOOP,
  };

  it('closes what is over and tells the open pages', async () => {
    const { service, diagnoses, events } = build({ open: [noRoom] });
    await service.sweep(NOW);
    expect(diagnoses.resolveAll).toHaveBeenCalledWith(['d2']);
    expect(events.emitCrashResolved).toHaveBeenCalledWith('a1', {
      containerName: null,
      category: CrashCategory.UNSCHEDULABLE,
      count: 1,
    });
  });

  it('explains an application that broke long after its deployment', async () => {
    const { service, diagnoses, events } = build({
      status: ApplicationStatus.DEGRADED,
      pods: [pod(null)],
      found: crash,
    });
    await service.sweep(NOW);
    expect(diagnoses.create).toHaveBeenCalledTimes(1);
    expect(events.emitCrashDiagnosis).toHaveBeenCalledTimes(1);
  });

  it('writes nothing twice, nor about a copy that is starting', async () => {
    const again = build({
      status: ApplicationStatus.DEGRADED,
      open: [diagnosis()],
      pods: [pod(null)],
      found: crash,
    });
    await again.service.sweep(NOW);
    expect(again.diagnoses.create).not.toHaveBeenCalled();
    const starting = build({
      status: ApplicationStatus.DEGRADED,
      pods: [pod(null, { bornAgo: 20 })],
      found: crash,
    });
    await starting.service.sweep(NOW);
    expect(starting.engine.analyze).not.toHaveBeenCalled();
  });

  it('does not write again what a person closed, until its copies are new', async () => {
    const broken = {
      status: ApplicationStatus.DEGRADED,
      pods: [pod(null, { bornAgo: 600 })],
      found: crash,
    };
    const same = build({ ...broken, closedAt: ago(60) });
    await same.service.sweep(NOW);
    expect(same.diagnoses.create).not.toHaveBeenCalled();
    const replaced = build({
      ...broken,
      pods: [pod(null, { bornAgo: 1200 }), ...broken.pods],
      closedAt: ago(900),
    });
    await replaced.service.sweep(NOW);
    expect(replaced.diagnoses.create).toHaveBeenCalledTimes(1);
  });

  it('leaves a copy that recovered alone, whatever its history says', async () => {
    const restarted = (readyFor: number | null) => {
      const copy = pod(readyFor);
      copy.status!.containerStatuses = [
        {
          name: 'web',
          restartCount: 5,
          state: { running: {} },
          lastState: { terminated: { exitCode: 1, reason: 'Error' } },
        } as k8s.V1ContainerStatus,
      ];
      return copy;
    };
    const engine = new DiagnosticEngineService(
      {
        getPodLogs: jest.fn().mockResolvedValue(''),
        listEventsFor: jest
          .fn()
          .mockResolvedValue([
            { reason: 'Unhealthy', type: 'Warning', message: 'Readiness' },
          ]),
      } as never,
      { match: () => null } as never,
    );
    const status = ApplicationStatus.DEGRADED;
    const well = build({ status, engine, pods: [restarted(300)] });
    await well.service.sweep(NOW);
    expect(well.diagnoses.create).not.toHaveBeenCalled();
    const unwell = build({ status, engine, pods: [restarted(null)] });
    await unwell.service.sweep(NOW);
    expect(unwell.diagnoses.create).toHaveBeenCalledTimes(1);
  });

  it('closes what a stopped application left, and nothing when the cluster does not answer', async () => {
    const stopped = build({
      status: ApplicationStatus.STOPPED,
      open: [diagnosis()],
      pods: [],
    });
    await stopped.service.sweep(NOW);
    expect(stopped.diagnoses.resolveAll).toHaveBeenCalledWith(['d1']);
    const silent = build({ open: [diagnosis()], pods: new Error('no') });
    await silent.service.sweep(NOW);
    expect(silent.diagnoses.resolveAll).not.toHaveBeenCalled();
  });
});
