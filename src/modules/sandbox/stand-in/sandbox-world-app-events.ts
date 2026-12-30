/** What happened to the example applications, and what runs of them now. */
import { AppAuditEventSummaryDto } from '../../applications/dto/application-response.dto';
import { CAUSES } from '../../problems/problem.words';
import { CrashCategory } from '../../scaling/enums/crash-category.enum';
import { DiagnosisSeverity } from '../../scaling/enums/diagnosis-severity.enum';
import { SuggestedActionType } from '../../scaling/enums/suggested-action-type.enum';
import {
  imagesOf,
  notInExampleWorld,
  RELEASED_DAYS_AGO,
  requireExampleApp,
} from './sandbox-world-apps';
import { daysAgo, mark, SandboxStandInQuery } from './sandbox-world-core';
import {
  limitMbOf,
  namespaceOf,
  podsOf,
  WORKER_CYCLE_MS,
  WORKER_ID,
  workerCycle,
} from './sandbox-world-pulse';

type Params = Record<string, string | undefined>;

/** Deploys, and for the worker the restarts the topology warns about. */
export function exampleApplicationEvents(
  now: number,
  query?: SandboxStandInQuery,
  params?: Params,
) {
  const app = requireExampleApp(params);
  const restarts =
    app.id === WORKER_ID
      ? [0, 1, 2].map((back) => ({
          id: `example-event-restart-${workerCycle(now) - back}`,
          eventType: 'restart',
          changeMetadata: {
            reason: 'OOMKilled',
            detail: `Memory reached its limit of ${limitMbOf(app)} MiB`,
          },
          createdAt: new Date((workerCycle(now) - back) * WORKER_CYCLE_MS),
        }))
      : [];
  const deploys = imagesOf(app).map((imageRef, index, all) => ({
    id: `example-event-deploy-${app.slug}-${all.length - index}`,
    eventType: 'deploy',
    changeMetadata: {},
    revisionNumber: all.length - index,
    imageRef,
    createdAt: new Date(daysAgo(now, RELEASED_DAYS_AGO[index])),
  }));
  const all = [...restarts, ...deploys].filter(
    (event) => !query?.type || event.eventType === query.type,
  );
  const offset = Number(query?.offset) || 0;
  const limit = Number(query?.limit) || all.length;
  return {
    events: all
      .slice(offset, offset + limit)
      .map((event) => mark(event)) as unknown as AppAuditEventSummaryDto[],
    total: all.length,
  };
}

export function exampleRuntime(
  _now: number,
  _query?: SandboxStandInQuery,
  params?: Params,
) {
  const app = requireExampleApp(params);
  const pods = podsOf(app);
  const nodes = Object.entries(app.on).flatMap(([node, count]) =>
    Array.from({ length: count }, () => node),
  );
  return mark({
    appId: app.id,
    deploymentName: app.slug,
    namespace: namespaceOf(app),
    replicas: {
      desired: pods.length,
      ready: pods.length,
      available: pods.length,
      unavailable: 0,
      updated: pods.length,
    },
    containers: [
      {
        name: app.slug,
        image: imagesOf(app)[0],
        requests: { cpu: `${app.cpuM}m`, memory: `${app.ramMb}Mi` },
        limits: { cpu: `${app.cpuM * 2}m`, memory: `${limitMbOf(app)}Mi` },
      },
    ],
    pods: pods.map((name, index) => ({
      name,
      node: nodes[index],
      role: 'worker',
      serverType: 'cx43',
      region: 'fsn1',
      phase: 'Running',
      ready: true,
    })),
    restartPending: null,
  });
}

/** Why the worker restarts, the way Flui explains a crash. */
export function exampleCrashDiagnoses(
  now: number,
  _query?: SandboxStandInQuery,
  params?: Params,
) {
  const app = requireExampleApp(params);
  if (app.id !== WORKER_ID) return [];
  const limit = limitMbOf(app);
  const at = new Date(workerCycle(now) * WORKER_CYCLE_MS);
  return [
    mark({
      id: 'example-diagnosis-1',
      applicationId: app.id,
      podName: podsOf(app)[0],
      containerName: app.slug,
      category: CrashCategory.OOM_KILLED,
      severity: DiagnosisSeverity.WARNING,
      title: 'The worker runs out of memory',
      explanation: `Its memory grows until it reaches the limit of ${limit} MiB, about every 20 minutes, and it is stopped and started again. The feed cache is what grows.`,
      evidence: {
        exitCode: 137,
        lastTerminationReason: 'OOMKilled',
        logsSnippet: `Out of memory: the process reached its limit of ${limit} MiB and was stopped (exit code 137)`,
      },
      patternMatchedKey: 'oom_killed',
      suggestedAction: {
        type: SuggestedActionType.MANUAL,
        message: `Raise the memory limit from ${limit} MiB to 640 MiB, or bound the feed cache.`,
      },
      resolvedAt: null,
      createdAt: at,
    }),
  ];
}

export function exampleCrashDiagnosis(
  now: number,
  query?: SandboxStandInQuery,
  params?: Params,
) {
  const found = exampleCrashDiagnoses(now, query, { id: params?.id }).find(
    (diagnosis) => diagnosis.id === params?.diagnosisId,
  );
  if (!found) throw notInExampleWorld();
  return found;
}

/** The same crash, the way the page of its problems lists it. */
export function exampleProblems(
  now: number,
  query?: SandboxStandInQuery,
  params?: Params,
) {
  const app = requireExampleApp(params);
  const { says, means, place } = CAUSES.out_of_memory;
  const problems = exampleCrashDiagnoses(now, query, params).map((d) => ({
    id: `diagnosis-${d.id}`,
    subjectKind: 'application',
    subjectId: app.id,
    subjectName: app.name,
    clusterId: null,
    cause: 'out_of_memory',
    title: `${app.name} ${says}`,
    short: 'Runs out of memory',
    means,
    detail: null,
    severity: d.severity,
    place,
    since: d.createdAt.toISOString(),
    endedAt: null,
    endIsRough: false,
    times: 1,
    diagnosisId: d.id,
  }));
  return mark({ problems, open: problems.length, infrastructure: false });
}
