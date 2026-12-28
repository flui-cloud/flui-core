export type Obj = {
  kind: string;
  metadata: {
    name: string;
    namespace?: string;
    labels?: Record<string, string>;
    uid?: string;
    ownerReferences?: Array<{ uid: string }>;
    deletionTimestamp?: string;
  };
  [key: string]: any;
};

export const ruleSaid = ({ metadata }: Obj): string => {
  if (metadata.name === 'flui-copy') return 'way out';
  return /^flui-(copy-steps|copy-poolers|copied-data)-/.test(metadata.name)
    ? 'fence'
    : 'way in';
};

/** As the cluster reads `key` and `key=value`. */
export const carries = ({ metadata }: Obj, selector: string): boolean => {
  return selector.split(',').every((one) => {
    const [key, value] = one.split('=');
    const has = metadata.labels?.[key];
    return value === undefined ? !!has : has === value;
  });
};

/** What the job that sends the files of an original says once all of them are there. */
export const sentWith = (more: Record<string, number>): string =>
  Object.entries({
    FILES: 3,
    BYTES: 2_000_000,
    SQLITE: 1,
    DAMAGED: 0,
    CHANGED: 0,
    ADDRESSES: 0,
    PASSWORDS: 0,
    SEVERAL: 0,
    UNVERIFIED: 0,
    UNSEARCHED: 0,
    ATTRIBUTES: 0,
    ...more,
    DONE: 'yes',
  })
    .map(([name, value]) => `FLUI_COPY_${name}=${value}`)
    .join('\n');

/** What the job that copies an engine by its own tools says, whichever it is. */
export const COPIED = [
  'DATABASE=0',
  'KEYS=5',
  'OBJECTS=5',
  'BYTES=1000',
  'DONE=yes',
]
  .map((l) => `FLUI_COPY_${l}`)
  .join('\n');

type End = { exitCode: number; reason?: string };

const phaseOf = (end?: End): string => {
  if (!end) return 'Running';
  return end.exitCode ? 'Failed' : 'Succeeded';
};

/** What the cluster shows of the pod of a job, by what keeps it from running or how it ended. */
export function podOfJob(
  o: Obj,
  creationTimestamp: Date,
  place: string | null,
  end?: End,
) {
  const { name } = o.metadata;
  if (place === 'waiting') {
    return {
      metadata: { name, creationTimestamp },
      spec: {},
      status: { phase: 'Pending' },
    };
  }
  if (place === 'no image') {
    const { image } = o.spec.template.spec.containers[0];
    const waiting = { reason: 'ImagePullBackOff' };
    return {
      metadata: { name, creationTimestamp },
      spec: { nodeName: 'n1' },
      status: {
        phase: 'Pending',
        containerStatuses: [{ name: 'step', image, state: { waiting } }],
      },
    };
  }
  return {
    metadata: { name, creationTimestamp },
    spec: { nodeName: 'n1' },
    status: {
      phase: phaseOf(end),
      containerStatuses: [
        {
          name: 'step',
          state: end ? { terminated: end } : { running: {} },
        },
      ],
    },
  };
}
