jest.mock('@kubernetes/client-node', () => ({}));

import { DumpFamily } from '../../backups/services/logical-dump.util';
import { FENCE_WAIT_NAME } from '../../applications/utils/fence-wait';
import { secretForms, stepObjects, tellable, whyFailed } from './step-job.core';
import { loadFiles, runFiles, verifyFiles } from './step-scripts.core';

const pod = {
  imagePullSecrets: [{ name: 'pull' }],
  affinity: { podAntiAffinity: {} },
  topologySpreadConstraints: [{}],
  initContainers: [{ name: FENCE_WAIT_NAME }, { name: 'own-setup' }],
  containers: [
    {
      name: 'api-c0d3x1',
      image: 'old',
      ports: [{ containerPort: 3000 }],
      livenessProbe: {},
      env: [{ name: 'NODE_ENV', value: 'production' }],
      envFrom: [{ secretRef: { name: 'api-c0d3x1-secret' } }],
      securityContext: { allowPrivilegeEscalation: false },
      resources: { limits: { memory: '256Mi' } },
      volumeMounts: [{ name: 'files', mountPath: '/data' }],
    },
    { name: 'sidecar' },
  ],
  volumes: [{ name: 'files' }, { name: 'of-the-sidecar' }],
};
const job = (more: object = {}) =>
  stepObjects({
    run: { id: 'ab12', kind: 'step', component: 'x' },
    namespace: 'i-shop-c0d3x1',
    pod,
    container: 'api-c0d3x1',
    image: 'ghcr.io/acme/shop@sha256:new',
    files: runFiles('npm run migrate'),
    ...more,
  } as never) as any;

describe('the time a job has', () => {
  const minutesOf = (kind: string) =>
    job({ run: { id: 'ab12', kind, component: 'x' } }).job.spec.template.spec
      .activeDeadlineSeconds / 60;

  it('is far more to put data back than it had to be saved', () => {
    expect(minutesOf('restore')).toBeGreaterThanOrEqual(2 * minutesOf('save'));
    expect(minutesOf('step')).toBe(30);
  });

  it('is said as it was when it is up', () => {
    const pod = {
      metadata: { name: 'x' },
      spec: { activeDeadlineSeconds: 14_400 },
      status: { phase: 'Failed', reason: 'DeadlineExceeded' },
    };
    expect(whyFailed(pod, {}).reason).toMatch(/more than 240 minutes/);
  });
});

describe('the job of a step', () => {
  it('runs once, as the application would, and nothing finds its pod as the application', () => {
    const { job: made, files } = job();
    expect(made.metadata.name).toBe('flui-step-ab12');
    expect(made.spec.backoffLimit).toBe(0);
    const { metadata, spec } = made.spec.template;
    expect(Object.keys(metadata.labels)).toEqual([
      'flui.cloud/instance-data',
      'app.kubernetes.io/managed-by',
    ]);
    expect(spec).toMatchObject({
      restartPolicy: 'Never',
      activeDeadlineSeconds: 1800,
      imagePullSecrets: [{ name: 'pull' }],
      initContainers: [{ name: FENCE_WAIT_NAME }],
    });
    expect(spec).not.toHaveProperty('affinity');
    expect(spec).not.toHaveProperty('topologySpreadConstraints');
    expect(spec.containers).toHaveLength(1);
    const [step] = spec.containers;
    expect(step).toMatchObject({
      image: 'ghcr.io/acme/shop@sha256:new',
      envFrom: [{ secretRef: { name: 'api-c0d3x1-secret' } }],
      securityContext: { allowPrivilegeEscalation: false },
      resources: { limits: { memory: '256Mi' } },
    });
    expect(step).not.toHaveProperty('ports');
    expect(step).not.toHaveProperty('livenessProbe');
    expect(spec.volumes.map((v: { name: string }) => v.name)).toEqual([
      'files',
      'flui-step',
    ]);
    // What it runs is never part of the job itself, where `$(…)` would be replaced.
    expect(JSON.stringify(made)).not.toContain('npm run migrate');
    expect(Buffer.from(files.data.main, 'base64').toString()).toContain(
      'npm run migrate',
    );
  });

  it('takes none of the volumes of a database, and little of the room', () => {
    const { spec } = job({ small: true }).job.spec.template;
    expect(spec.volumes.map((v: { name: string }) => v.name)).toEqual([
      'flui-step',
    ]);
    expect(spec.containers[0].resources.limits.memory).toBe('512Mi');
  });

  it('works on whole volumes where it is told, and on the server it is told', () => {
    const { spec } = job({
      small: true,
      on: 'worker-2',
      mounts: [
        { claim: 'db-data', at: '/from', readOnly: true },
        { claim: 'flui-saved-3-v1', at: '/to' },
      ],
    }).job.spec.template;
    const claims = spec.volumes.flatMap(
      (v: { persistentVolumeClaim?: { claimName: string } }) =>
        v.persistentVolumeClaim ? [v.persistentVolumeClaim.claimName] : [],
    );
    expect(claims).toEqual(['db-data', 'flui-saved-3-v1']);
    const mounts = spec.containers[0].volumeMounts;
    expect(mounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mountPath: '/from', readOnly: true }),
        expect.objectContaining({ mountPath: '/to' }),
      ]),
    );
    expect(
      mounts.find((m: { mountPath: string }) => m.mountPath === '/to').readOnly,
    ).toBeFalsy();
    expect(JSON.stringify(spec.affinity.nodeAffinity)).toContain('worker-2');
  });
});

describe('why a step failed', () => {
  const ended = (state: object, more = {}) => ({
    status: { containerStatuses: [{ name: 'step', state }], ...more },
  });
  it.each([
    [undefined, false],
    [ended({ terminated: { exitCode: 2 } }), false],
    [ended({ terminated: { exitCode: 137, reason: 'OOMKilled' } }), false],
    [
      ended({ terminated: { exitCode: 137 } }, { reason: 'DeadlineExceeded' }),
      false,
    ],
    [ended({ running: {} }), false],
    [ended({ terminated: { exitCode: 128, reason: 'StartError' } }), true],
    [
      ended(
        { waiting: { reason: 'ImagePullBackOff' } },
        { reason: 'DeadlineExceeded' },
      ),
      true,
    ],
    [
      ended(
        { waiting: { reason: 'PodInitializing' } },
        {
          initContainerStatuses: [
            { name: FENCE_WAIT_NAME, state: { terminated: { exitCode: 1 } } },
          ],
        },
      ),
      true,
    ],
    // Its server may have gone right after it started, before it could say so.
    [ended({ waiting: { reason: 'PodInitializing' } }), false],
    [{ status: { phase: 'Failed', reason: 'Evicted' } }, false],
    [{ status: { phase: 'Failed', reason: 'DeadlineExceeded' } }, false],
  ])('is only harmless when its program never started: %j', (one, harmless) => {
    expect(whyFailed(one as never).untouched).toBe(harmless);
  });
});

it('says which image did not come, of whatever part of it', () => {
  const lacks = {
    state: { waiting: { reason: 'ImagePullBackOff' } },
    image: 'acme/db:9',
  };
  const waits = {
    name: 'step',
    state: { waiting: { reason: 'PodInitializing' } },
  };
  for (const statuses of [
    {
      initContainerStatuses: [{ name: 'before', ...lacks }],
      containerStatuses: [waits],
    },
    { containerStatuses: [{ name: 'step', ...lacks }] },
  ]) {
    const pod = {
      status: { phase: 'Failed', reason: 'DeadlineExceeded', ...statuses },
    };
    const end = whyFailed(pod as never);
    expect(end.reason).toContain('The image acme/db:9 could not be downloaded');
    expect(end.untouched).toBe(true);
  }
});

describe('the output of a step', () => {
  it('has no secret in it, however it is written, nor half of one', () => {
    const forms = secretForms(['p@ss word', 'abc', 'line-one\nline-two']);
    const log = 'p@ss word p%40ss%20word abc line-two';
    expect(tellable(log, forms)).toBe('*** *** abc ***');
    const long = `${'x'.repeat(50)}\n`.repeat(200);
    expect(tellable(long, forms).startsWith('x'.repeat(50))).toBe(true);
  });
});

describe('what runs on a database', () => {
  it('says nothing of the answer of a check', () => {
    const { main } = verifyFiles(DumpFamily.POSTGRES, {
      sql: 'SELECT 1',
      expect: '1',
    });
    expect(main).not.toMatch(/echo .*GOT/);
  });

  it('loads sample data in one go, and reads what is compressed whole first', () => {
    const { main } = loadFiles(DumpFamily.POSTGRES, Buffer.from('x'));
    expect(main).toContain('--single-transaction');
    expect(main).toContain('gzip -t');
  });
});
