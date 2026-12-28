import {
  BETWEEN,
  FETCH_RESOURCES,
  Fetch,
  fetchScript,
} from '../../../backups/services/logical-load.util';
import { RCLONE_IMAGE } from '../../../backups/backups.constants';
import { DATA_JOB_LABEL } from '../../../infrastructure/egress/egress-policy.core';
import { asWritten } from '../../../infrastructure/shared/utils/container-command.util';
import { jobName } from '../step-job.core';
import { FILES, StepFiles } from '../step-scripts.core';
import { SCRATCH } from './restored-scripts.core';

/** Counts from when the job is made, so it also ends one no server has room for. */
const WHOLE_SECONDS = 3 * 3600;
const READING_SECONDS = 2 * 3600;
/** It holds no data and no key once it is over, only how it ended. */
const GOES_AFTER_SECONDS = 24 * 3600;
const SCRIPTS = 'flui-step';
const GIB = 1024 ** 3;

export interface RestoredJob {
  run: string;
  namespace: string;
  /** The one of the original, so that a server opens what a server of its own wrote. */
  image: string;
  /** What lays the files of a backup down, before they are opened. */
  before?: { image: string; command: string[] };
  /** What is read of a dump while it is loaded, by a container of its own. */
  fetches?: Fetch[];
  files: StepFiles;
  env: Record<string, string>;
  /** What only reading the backup needs: its keys are here and nowhere else. */
  reader: Record<string, string>;
  /** Backups made of files are opened next to the load, in this much. */
  scratch?: { asks: number; most: number };
  imagePullSecrets: unknown[];
  tolerations: unknown[];
}

const gibs = (bytes: number) => `${Math.max(Math.ceil(bytes / GIB), 1)}Gi`;

/** The job and its secret bear the name of the copy they stand for, so whatever clears one clears the other. */
export function restoredObjects(job: RestoredJob): {
  secret: Record<string, unknown>;
  job: Record<string, unknown>;
} {
  const name = jobName({ id: job.run, kind: 'copy' });
  const labels = {
    [DATA_JOB_LABEL]: job.run,
    'app.kubernetes.io/managed-by': 'flui',
  };
  const metadata = { name, namespace: job.namespace, labels };
  const { scratch } = job;
  const room = { name: 'scratch', mountPath: SCRATCH };
  const encoded = Object.entries({ ...job.files, ...job.reader }).map(
    ([key, value]) => [key, Buffer.from(value as string).toString('base64')],
  );
  const own = Object.entries(job.env).map(([key, value]) => ({
    name: key,
    value,
  }));
  const reads = Object.keys(job.reader).map((key) => ({
    name: key,
    valueFrom: { secretKeyRef: { name, key } },
  }));
  return {
    secret: {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata,
      data: Object.fromEntries(encoded),
    },
    job: {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata,
      spec: {
        backoffLimit: 0,
        activeDeadlineSeconds: WHOLE_SECONDS,
        ttlSecondsAfterFinished: GOES_AFTER_SECONDS,
        template: {
          metadata: { labels },
          spec: {
            restartPolicy: 'Never',
            activeDeadlineSeconds: READING_SECONDS,
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            imagePullSecrets: job.imagePullSecrets,
            tolerations: job.tolerations,
            shareProcessNamespace: false,
            initContainers: job.before
              ? [
                  {
                    name: 'before',
                    image: job.before.image,
                    command: job.before.command.map(asWritten),
                    env: [...own, ...reads],
                    resources: {
                      requests: { cpu: '50m', memory: '64Mi' },
                      limits: { memory: '1Gi' },
                    },
                    volumeMounts: [room],
                  },
                ]
              : [],
            containers: [
              {
                name: 'step',
                image: job.image,
                command: ['/bin/sh', `${FILES}/main`],
                env: own,
                resources: {
                  requests: {
                    cpu: '50m',
                    memory: scratch ? '256Mi' : '64Mi',
                    ...(scratch
                      ? { 'ephemeral-storage': gibs(scratch.asks) }
                      : {}),
                  },
                  limits: {
                    memory: scratch ? '1Gi' : '512Mi',
                    // Its own, or the space gives it less than a large database takes.
                    ...(scratch
                      ? { 'ephemeral-storage': gibs(scratch.most) }
                      : {}),
                  },
                },
                volumeMounts: [
                  ...(scratch ? [room] : BETWEEN.loads),
                  { name: SCRIPTS, mountPath: FILES, readOnly: true },
                ],
              },
              ...(job.fetches
                ? [
                    {
                      name: 'fetch',
                      image: RCLONE_IMAGE,
                      command: [
                        '/bin/sh',
                        '-c',
                        asWritten(fetchScript(job.fetches)),
                      ],
                      env: reads,
                      resources: FETCH_RESOURCES,
                      volumeMounts: BETWEEN.fetches,
                    },
                  ]
                : []),
            ],
            volumes: [
              ...(scratch
                ? [
                    {
                      name: room.name,
                      emptyDir: { sizeLimit: gibs(scratch.most) },
                    },
                  ]
                : BETWEEN.volumes),
              {
                name: SCRIPTS,
                secret: {
                  secretName: name,
                  defaultMode: 0o555,
                  items: Object.keys(job.files).map((key) => ({
                    key,
                    path: key,
                  })),
                },
              },
            ],
          },
        },
      },
    },
  };
}
