/* eslint-disable sonarjs/publicly-writable-directories --
   The paths are inside a container nobody else is in. */
import { DATA_COPY_IMAGE } from '../../../../../config/platform-images.config';
import {
  CLONE_DATA_LABEL,
  DATA_JOB_LABEL,
} from '../../../../infrastructure/egress/egress-policy.core';
import type { DumpTarget } from '../../../../backups/services/dump-target.util';
import type { DataRun } from '../../instance-data.core';
import { FROM, TO } from '../../volume-copies.core';
import type { StepJob } from '../../step-job.core';
import type { EngineFacts } from './engine-copy';
import {
  Needles,
  RECEIVES_VOLUMES,
  VOLUMES_PORT,
  VOLUME_COPY,
  needlesFile,
} from './volume.core';

/** The job of the copy that waits for the one beside the original, by the name of that one's run. */
export const receiverOf = (run: Pick<DataRun, 'id'>): string => `${run.id}-to`;
export const receiverName = (run: Pick<DataRun, 'id'>): string =>
  `flui-copy-${run.id}`;

/** What writes in the copy, as the runner prepares it for one of its applications. */
export type Receiving = Pick<StepJob, 'pod' | 'container'> & {
  claims: string[];
  /** Its volumes are folders of a disk everything on that server shares. */
  folder: boolean;
};

export interface VolumesCopied {
  run: DataRun;
  /** The same on both sides, and nobody else's. */
  token: string;
  from: { target: DumpTarget; claims: string[] };
  to: Receiving & { namespace: string; clone?: string };
  facts: Pick<EngineFacts, 'memory' | 'disk'>;
  needles: Needles;
  goesAfterSeconds: number;
  /** What changed is read once more, when whoever writes there was stopped. */
  twice?: boolean;
}

/** Reading all of it, waiting for the original to stop, and reading what changed. */
const TWICE_MINUTES = 75;

const mounted = (claims: string[], at: string, readOnly = false) =>
  claims.map((claim, i) => ({
    claim,
    at: `${at}/${i}`,
    ...(readOnly ? { readOnly } : {}),
  }));

/** One reads beside the original and one writes in the copy: a volume is only ever used in its own space. */
export function volumeJobs({
  run,
  token,
  from,
  to,
  facts,
  needles,
  goesAfterSeconds,
  twice,
}: VolumesCopied): StepJob & { receiver: StepJob } {
  const { target } = from;
  const { memory, disk } = facts;
  const asked = (what: 'requests' | 'limits') => ({
    memory: String(memory[what]),
    'ephemeral-storage': String(disk[what]),
  });
  const minutes = twice ? { minutes: TWICE_MINUTES } : {};
  return {
    run,
    namespace: target.namespace,
    files: { ...VOLUME_COPY.files, token, needles: needlesFile(needles) },
    env: {
      FLUI_TO_HOST: `${receiverName(run)}.${to.namespace}.svc.cluster.local`,
      FLUI_TO_PORT: String(VOLUMES_PORT),
      ...(twice ? { FLUI_TWICE: 'yes' } : {}),
      ...(to.clone ? { FLUI_STAYS: 'yes' } : {}),
    },
    ...minutes,
    pod: {
      containers: [
        {
          name: 'step',
          resources: {
            requests: { cpu: '50m', ...asked('requests') },
            limits: { cpu: '500m', ...asked('limits') },
          },
          securityContext: {
            allowPrivilegeEscalation: false,
            capabilities: { drop: ['ALL'], add: ['DAC_OVERRIDE'] },
          },
        },
      ],
      tolerations: target.tolerations,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      securityContext: {
        runAsUser: 0,
        runAsGroup: 0,
        seccompProfile: { type: 'RuntimeDefault' },
      },
    },
    container: 'step',
    image: DATA_COPY_IMAGE,
    mounts: mounted(from.claims, FROM, true),
    on: target.node,
    goesAfterSeconds,
    receiver: {
      run: { ...run, id: receiverOf(run) },
      namespace: to.namespace,
      files: { ...RECEIVES_VOLUMES, token },
      env: {
        FLUI_TO_PORT: String(VOLUMES_PORT),
        ...(to.folder ? { FLUI_FOLDER: 'yes' } : {}),
      },
      pod: to.pod,
      container: to.container,
      image: DATA_COPY_IMAGE,
      mounts: mounted(to.claims, TO),
      goesAfterSeconds,
      ...(to.clone ? { clone: to.clone } : {}),
      ...minutes,
    },
  };
}

/** How the one that sends finds the one that receives. */
export const receiverService = (
  namespace: string,
  run: Pick<DataRun, 'id'>,
  clone?: string,
) => ({
  apiVersion: 'v1',
  kind: 'Service',
  metadata: {
    name: receiverName(run),
    namespace,
    labels: {
      'app.kubernetes.io/managed-by': 'flui',
      ...(clone ? { [CLONE_DATA_LABEL]: clone } : {}),
    },
  },
  spec: {
    selector: { [DATA_JOB_LABEL]: receiverOf(run) },
    ports: [{ protocol: 'TCP', port: VOLUMES_PORT, targetPort: VOLUMES_PORT }],
  },
});

/** Read by the job beside the original, which then reads what changed. Asked again, it is the same. */
export const READ_AGAIN = ['touch', '/tmp/again'];
