jest.mock('@kubernetes/client-node', () => ({}));

import { ApplicationReconciliationService } from './application-reconciliation.service';
import { ApplicationStatus } from '../enums/application-status.enum';
import { ApplicationResourceStatus } from '../enums/application-resource-status.enum';
import {
  PAUSED_AT_ANNOTATION,
  PAUSED_LABEL,
  PAUSED_UNTIL_ANNOTATION,
} from '../../infrastructure/shared/utils/volume-pause-marks';

const pendingForRoom = {
  metadata: { name: 'probe-a' },
  status: {
    phase: 'Pending',
    conditions: [
      {
        type: 'PodScheduled',
        status: 'False',
        reason: 'Unschedulable',
        message: '0/1 nodes are available: 1 Insufficient memory.',
      },
    ],
  },
};
const running = {
  metadata: { name: 'probe-b' },
  status: { phase: 'Running', containerStatuses: [{ ready: true }] },
};

async function reconcile(
  pods: unknown[],
  readyReplicas: number,
  more: object = {},
  marks: { labels?: object; annotations?: object } = {},
  ask: 'reconcileOne' | 'reconcileObserved' = 'reconcileOne',
) {
  const read = jest.fn();
  const written = { apps: [] as object[], resources: [] as object[] };
  const release = { markCurrentReleaseFailed: jest.fn(async () => null) };
  const app = {
    id: 'app-1',
    name: 'probe',
    slug: 'probe',
    clusterId: 'c1',
    k8sNamespace: 'ns',
    status: ApplicationStatus.PROVISIONING,
    category: 'user',
    metadata: {},
    ...more,
  };
  const service = new (ApplicationReconciliationService as unknown as new (
    ...args: unknown[]
  ) => ApplicationReconciliationService)(
    { findOne: async () => ({ id: 'c1', kubeconfigEncrypted: 'enc' }) },
    {
      getResource: async () => (
        read(),
        {
          metadata: { resourceVersion: '1', annotations: {}, ...marks },
          spec: { replicas: 2 },
          status: {
            readyReplicas,
            replicas: 2,
            unavailableReplicas: 2 - readyReplicas,
            conditions: [
              {
                type: 'Progressing',
                status: 'False',
                reason: 'ProgressDeadlineExceeded',
              },
            ],
          },
        }
      ),
      listPodsByLabel: async () => pods,
    },
    { decrypt: () => 'kubeconfig' },
    {
      findById: async () => app,
      update: async (_id: string, set: object) => {
        written.apps.push(set);
        return app;
      },
    },
    {
      findByApplicationId: async () => [
        {
          id: 'res-1',
          kind: 'Deployment',
          name: 'probe',
          namespace: 'ns',
          metadata: {},
        },
      ],
      update: async (_id: string, set: object) => {
        written.resources.push(set);
      },
      findById: async () => ({
        id: 'res-1',
        status: ApplicationResourceStatus.DEGRADED,
        reconciliationStatus: 'IN_SYNC',
      }),
    },
    undefined,
    release,
  );
  const summary = (await service[ask]('app-1')) as Awaited<
    ReturnType<typeof service.reconcileOne>
  >;
  return { summary, release, read, written };
}

describe('an application whose replicas wait for a node with room', () => {
  it('is waiting for room, not degraded, when it never started — and no release is failed', async () => {
    const { summary, release } = await reconcile([pendingForRoom], 0);
    expect(summary.newStatus).toBe(ApplicationStatus.WAITING_FOR_ROOM);
    expect(release.markCurrentReleaseFailed).not.toHaveBeenCalled();
  });

  it('is running when it serves and only extra replicas wait', async () => {
    const { summary } = await reconcile([running, pendingForRoom], 1);
    expect(summary.newStatus).toBe(ApplicationStatus.RUNNING);
  });

  it('stays degraded when nothing waits for room', async () => {
    const { summary } = await reconcile([running], 1);
    expect(summary.newStatus).not.toBe(ApplicationStatus.WAITING_FOR_ROOM);
  });
});

describe('an application stopped for a copy of its data', () => {
  const minutes = (n: number) => new Date(Date.now() + n * 60_000);
  const stoppedFor = (until: Date) => ({
    labels: { [PAUSED_LABEL]: 'true' },
    annotations: {
      [PAUSED_AT_ANNOTATION]: minutes(-5).toISOString(),
      [PAUSED_UNTIL_ANNOTATION]: until.toISOString(),
    },
  });
  const runs = { status: ApplicationStatus.RUNNING };

  it('is shown as it was: that nothing of it runs is no fault', async () => {
    const { summary, written, release } = await reconcile(
      [],
      0,
      runs,
      stoppedFor(minutes(5)),
    );
    expect(summary.newStatus).toBe(ApplicationStatus.RUNNING);
    expect(written.apps).toEqual([{ lastReconciliationAt: expect.any(Date) }]);
    expect(written.resources).toEqual([]);
    expect(release.markCurrentReleaseFailed).not.toHaveBeenCalled();
  });

  it('is looked at as always once it should run again', async () => {
    const { written } = await reconcile([], 0, runs, stoppedFor(minutes(-1)));
    expect(written.apps[0]).not.toHaveProperty(
      'status',
      ApplicationStatus.RUNNING,
    );
    expect(written.apps[0]).toHaveProperty('status');
    expect(written.resources).toHaveLength(1);
  });
});

describe('an application that was started again after a copy of its data', () => {
  const lookedAt = (status: ApplicationStatus) =>
    reconcile([], 0, { status }, {}, 'reconcileObserved');

  it.each([
    ApplicationStatus.STOPPED,
    ApplicationStatus.UPDATING,
    ApplicationStatus.DELETING,
  ])('is left as somebody made it meanwhile: %s', async (status) => {
    const { read, written } = await lookedAt(status);
    expect(read).not.toHaveBeenCalled();
    expect(written).toEqual({ apps: [], resources: [] });
  });

  it.each([ApplicationStatus.RUNNING, ApplicationStatus.DEGRADED])(
    'is shown as it is when it should run: %s',
    async (status) => {
      const { written } = await lookedAt(status);
      expect(written.apps[0]).toHaveProperty('status');
    },
  );
});

describe('an application that is stopped', () => {
  const stopped = { status: ApplicationStatus.STOPPED, replicas: 0 };

  it('is left as it is when it sleeps with its temporary instance', async () => {
    const { summary, release, read } = await reconcile([], 0, {
      ...stopped,
      stackInstanceId: 'i1',
    });
    expect(read).not.toHaveBeenCalled();
    expect(summary.newStatus ?? stopped.status).toBe(stopped.status);
    expect(release.markCurrentReleaseFailed).not.toHaveBeenCalled();
  });

  it.each([
    ['is permanent', stopped],
    [
      'runs in a temporary instance',
      { status: ApplicationStatus.RUNNING, replicas: 1, stackInstanceId: 'i1' },
    ],
  ])('is looked at as always when it %s', async (_when, app) => {
    expect((await reconcile([], 0, app)).read).toHaveBeenCalled();
  });
});
