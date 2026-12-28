import {
  FENCE_WAIT_NAME,
  fenceWaitContainer,
} from '../../applications/utils/fence-wait';
import {
  CLONE_DATA_LABEL,
  DATA_JOB_LABEL,
} from '../../infrastructure/egress/egress-policy.core';
import { imageNotArriving } from '../../infrastructure/shared/utils/image-download.util';
import type { DataRun } from './instance-data.core';
import { FILES, StepFiles } from './step-scripts.core';

export const STEP_MINUTES = 30;
/** What was saved in its time comes back in it, on a server that is slower or busier. */
const MINUTES: Partial<Record<DataRun['kind'], number>> = {
  look: 60,
  save: 60,
  restore: 240,
};
/** How long one waits for a server with room, which leaves time for the step itself. */
export const ROOM_MINUTES = 30;
/** What the cluster takes in one piece, less what goes around it. */
export const MOST_BYTES = 900 * 1024;

const FILES_VOLUME = 'flui-step';

export const jobName = ({ id, kind }: Pick<DataRun, 'id' | 'kind'>): string =>
  `flui-${kind}-${id}`;

interface Container {
  name: string;
  image?: string;
  env?: Array<{ name: string }>;
  envFrom?: unknown[];
  workingDir?: string;
  securityContext?: unknown;
  resources?: unknown;
  volumeMounts?: Array<{ name: string }>;
}

export interface PodSpec {
  containers: Container[];
  initContainers?: Container[];
  volumes?: Array<{ name: string }>;
  [key: string]: unknown;
}

export interface StepJob {
  run: Pick<DataRun, 'id' | 'kind' | 'component'>;
  namespace: string;
  /** How the application runs in the instance: its variables, its limits, its rules. */
  pod: PodSpec;
  /** Its name in the pod, when it is not alone there. */
  container: string;
  image: string;
  files: StepFiles;
  env?: Record<string, string>;
  /** For a tool that only talks to a database: none of its volumes, and as little as a dump asks for. */
  small?: boolean;
  /** The most processor it may have, when it is small and nothing else runs. */
  cpu?: string;
  /** Whole volumes it works on, by where it finds each. */
  mounts?: Array<{ claim: string; at: string; readOnly?: boolean }>;
  /** The permanent copy it is for, whose space is one others use too. */
  clone?: string;
  /** The server it runs on only when no other has room. */
  notOn?: string;
  /** The only server it may run on. */
  on?: string;
  /** Once over it goes by itself, for one that is not in the space of the instance. */
  goesAfterSeconds?: number;
  /** How long it may run, when that is not as long as any of its kind. */
  minutes?: number;
  /** What takes in what this one sends, and is there before it. */
  receiver?: StepJob;
}

const SMALL = {
  requests: { cpu: '50m', memory: '64Mi' },
  limits: { cpu: '500m', memory: '512Mi' },
};

const smallOf = ({ cpu }: Pick<StepJob, 'cpu'>) =>
  cpu ? { ...SMALL, limits: { ...SMALL.limits, cpu } } : SMALL;

/** Of a pod that serves, and of no use to one that ends. */
const NOT_FOR_A_JOB = new Set([
  'affinity',
  'topologySpreadConstraints',
  'terminationGracePeriodSeconds',
  'hostname',
  'subdomain',
]);

const onlyOn = (server: string) => ({
  nodeAffinity: {
    requiredDuringSchedulingIgnoredDuringExecution: {
      nodeSelectorTerms: [
        {
          matchFields: [
            { key: 'metadata.name', operator: 'In', values: [server] },
          ],
        },
      ],
    },
  },
});

const preferOthersTo = (server: string) => ({
  nodeAffinity: {
    preferredDuringSchedulingIgnoredDuringExecution: [
      {
        weight: 100,
        preference: {
          matchFields: [
            { key: 'metadata.name', operator: 'NotIn', values: [server] },
          ],
        },
      },
    ],
  },
});

export function stepObjects(job: StepJob): {
  files: Record<string, unknown>;
  job: Record<string, unknown>;
} {
  const name = jobName(job.run);
  const minutes = job.minutes ?? MINUTES[job.run.kind] ?? STEP_MINUTES;
  // Never what a service or a release finds its pods by.
  const labels = {
    [DATA_JOB_LABEL]: job.run.id,
    ...(job.clone ? { [CLONE_DATA_LABEL]: job.clone } : {}),
    'app.kubernetes.io/managed-by': 'flui',
  };
  const metadata = { name, namespace: job.namespace, labels };
  const main =
    job.pod.containers.find((c) => c.name === job.container) ??
    job.pod.containers[0];
  const own = job.small ? [] : (main.volumeMounts ?? []);
  const mounted = new Set(own.map((m) => m.name));
  const mounts = (job.mounts ?? []).map((m, i) => ({
    ...m,
    name: `flui-volume-${i}`,
  }));
  const spec = Object.fromEntries(
    Object.entries(job.pod).filter(([key]) => !NOT_FOR_A_JOB.has(key)),
  );
  return {
    files: {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata,
      data: Object.fromEntries(
        Object.entries(job.files).map(([file, content]) => [
          file,
          Buffer.from(content as string).toString('base64'),
        ]),
      ),
    },
    job: {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata,
      spec: {
        backoffLimit: 0,
        // Counts from when it is made, so it also ends one no server has room for.
        activeDeadlineSeconds: (minutes + ROOM_MINUTES) * 60,
        ...(job.goesAfterSeconds
          ? { ttlSecondsAfterFinished: job.goesAfterSeconds }
          : {}),
        template: {
          metadata: { labels },
          spec: {
            ...spec,
            ...(job.notOn ? { affinity: preferOthersTo(job.notOn) } : {}),
            ...(job.on ? { affinity: onlyOn(job.on) } : {}),
            restartPolicy: 'Never',
            // On the pod, which stays with its output when its time is up.
            activeDeadlineSeconds: minutes * 60,
            // An application that stays waits for no rules, and what prepares its data does.
            initContainers: job.clone
              ? [fenceWaitContainer()]
              : (job.pod.initContainers ?? []).filter(
                  (c) => c.name === FENCE_WAIT_NAME,
                ),
            containers: [
              {
                name: 'step',
                image: job.image,
                command: ['/bin/sh', `${FILES}/main`],
                ...(main.workingDir ? { workingDir: main.workingDir } : {}),
                env: [
                  ...(main.env ?? []),
                  ...Object.entries(job.env ?? {}).map(([key, value]) => ({
                    name: key,
                    value,
                  })),
                ],
                envFrom: main.envFrom ?? [],
                ...(main.securityContext
                  ? { securityContext: main.securityContext }
                  : {}),
                resources: job.small ? smallOf(job) : (main.resources ?? {}),
                volumeMounts: [
                  ...own,
                  { name: FILES_VOLUME, mountPath: FILES, readOnly: true },
                  ...mounts.map(({ name, at, readOnly }) => ({
                    name,
                    mountPath: at,
                    ...(readOnly ? { readOnly } : {}),
                  })),
                ],
              },
            ],
            volumes: [
              ...(job.pod.volumes ?? []).filter((v) => mounted.has(v.name)),
              {
                name: FILES_VOLUME,
                secret: { secretName: name, defaultMode: 0o555 },
              },
              ...mounts.map(({ name, claim }) => ({
                name,
                persistentVolumeClaim: { claimName: claim },
              })),
            ],
          },
        },
      },
    },
  };
}

interface State {
  running?: unknown;
  waiting?: { reason?: string; message?: string };
  terminated?: { exitCode?: number; reason?: string };
}

interface Status {
  name: string;
  image?: string;
  state?: State;
  lastState?: State;
}

export interface StepPod {
  metadata?: {
    name?: string;
    uid?: string;
    resourceVersion?: string;
    creationTimestamp?: Date;
  };
  spec?: { nodeName?: string; activeDeadlineSeconds?: number };
  status?: {
    phase?: string;
    reason?: string;
    containerStatuses?: Status[];
    initContainerStatuses?: Status[];
  };
}

export interface JobStatus {
  conditions?: Array<{ type: string; status: string }>;
  succeeded?: number;
  failed?: number;
  uncountedTerminatedPods?: { succeeded?: string[]; failed?: string[] };
}

/** Its image could not run at all, which is not the same as ending badly. */
const NEVER_RAN = new Set(['StartError', 'ContainerCannotRun']);

export interface StepEnd {
  reason: string;
  /** Its program never started. */
  untouched: boolean;
}

/** Every pod a job had is counted before it may go, so none counted is none that ever was. */
export const neverHadPod = (status: JobStatus | undefined): boolean => {
  const { succeeded, failed, uncountedTerminatedPods: more } = status ?? {};
  return !(
    succeeded ||
    failed ||
    more?.succeeded?.length ||
    more?.failed?.length
  );
};

/** No server took it, and none has in the time it may wait. */
export const waitedTooLong = (pod: StepPod | undefined, now: number): boolean =>
  !!pod &&
  !pod.spec?.nodeName &&
  pod.status?.phase === 'Pending' &&
  now - new Date(pod.metadata.creationTimestamp).getTime() >
    ROOM_MINUTES * 60_000;

export const NO_SERVER: StepEnd = {
  reason: `No server had room for it for ${ROOM_MINUTES} minutes.`,
  untouched: true,
};

/** The cluster says no to it as it is written, each time it is tried. */
export const NOT_ACCEPTED: StepEnd = {
  reason:
    'The cluster did not accept it, and would not if it were tried again. This is a fault of Flui: please report it.',
  untouched: true,
};

const TRIED_FOR_MS = 60_000;

/** Its pod was refused for what it asks for, and not for lack of room, which others may free. */
export const isNotAccepted = (
  job: { metadata?: { creationTimestamp?: Date | string } },
  events: Array<{ type?: string; reason?: string; message?: string }>,
  now: number,
): boolean =>
  now - new Date(job.metadata?.creationTimestamp ?? now).getTime() >
    TRIED_FOR_MS &&
  events.some(
    (e) =>
      e.type === 'Warning' &&
      e.reason === 'FailedCreate' &&
      /^Error creating: Pod ".*" is invalid: /s.test(e.message ?? ''),
  );

export const noImage = (image: string): StepEnd => ({
  reason: `The image ${image} could not be downloaded: it is not there any more, its registry does not let Flui have it, or does not answer.`,
  untouched: true,
});

/**
 * The server itself says that its program was never started. A state read of a
 * server that went meanwhile says what it last knew, which proves nothing.
 */
export function neverStarted({ status }: StepPod): boolean {
  const step = status?.containerStatuses?.find((s) => s.name === 'step');
  if (!step?.state?.waiting || step.lastState?.terminated) return false;
  return (
    status.reason === 'DeadlineExceeded' ||
    !!status.initContainerStatuses?.some((s) => s.state?.terminated?.exitCode)
  );
}

const minutesOf = ({ spec }: StepPod): number =>
  spec?.activeDeadlineSeconds ? spec.activeDeadlineSeconds / 60 : STEP_MINUTES;

/** Why a job that failed did, in words for people. Unless something proves it changed nothing, it may have. */
export function whyFailed(
  pod: StepPod | undefined,
  status?: JobStatus,
): StepEnd {
  if (!pod && status && neverHadPod(status)) {
    return {
      reason:
        'There was no room for it within the limits of this temporary instance.',
      untouched: true,
    };
  }
  if (!pod) {
    return {
      reason: 'It was stopped before it ended, and its output is lost.',
      untouched: false,
    };
  }
  const step = pod.status?.containerStatuses?.find((s) => s.name === 'step');
  const state = step?.state;
  const ended = state?.terminated;
  if (NEVER_RAN.has(ended?.reason)) {
    return {
      reason:
        'Its image could not run it. A step needs an image with a shell (/bin/sh).',
      untouched: true,
    };
  }
  if (neverStarted(pod)) {
    const missing = imageNotArriving(pod);
    if (missing) return noImage(missing.image);
    return {
      reason: `It did not start in time${state.waiting.reason ? ` (${state.waiting.reason})` : ''}.`,
      untouched: true,
    };
  }
  if (pod.status?.reason === 'DeadlineExceeded') {
    return {
      reason: `It ran for more than ${minutesOf(pod)} minutes and was stopped.`,
      untouched: false,
    };
  }
  if (!ended) {
    return {
      reason: `It was stopped before it ended${pod.status?.reason ? ` (${pod.status.reason})` : ''}.`,
      untouched: false,
    };
  }
  return ended.reason === 'OOMKilled'
    ? {
        reason: 'It used all the memory it may have and was stopped.',
        untouched: false,
      }
    : {
        reason: `It ended with code ${ended.exitCode ?? 'unknown'}.`,
        untouched: false,
      };
}

const STAYS_INSIDE =
  'A step reaches only the other parts of the copy: not the internet, nor what the stack shares.';
const NO_ANSWER =
  /ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|connection refused|connect(ion)? time(d )?out|operation timed out|i\/o timeout|timeout expired|no route to host|network is unreachable|could not connect|can't connect/i;

/** For a command that was refused by the network, or waited for it until its time was up. */
export const aboutNetwork = (log: string, reason: string): string =>
  NO_ANSWER.test(log) || reason.includes(`more than ${STEP_MINUTES} minutes`)
    ? `${reason} ${STAYS_INSIDE}`
    : reason;

const LOG_CHARS = 4000;

/** Every way a secret may be written in the output of a program, the longest first. */
export function secretForms(secrets: string[]): string[] {
  const forms = secrets.flatMap((s) => [
    s,
    encodeURIComponent(s),
    ...(s.includes('\n') ? s.split('\n') : []),
  ]);
  return [...new Set(forms.map((f) => f.trim()))]
    .filter((f) => f.length >= 4)
    .sort((a, b) => b.length - a.length);
}

export function tellable(log: string, forms: string[]): string {
  const hidden = forms.reduce((text, f) => text.split(f).join('***'), log);
  // A line cut at the start could begin with half a secret.
  const cut = hidden.slice(-LOG_CHARS);
  return cut.length < hidden.length ? cut.slice(cut.indexOf('\n') + 1) : cut;
}
