jest.mock('@kubernetes/client-node', () => ({}));

import { ConflictException } from '@nestjs/common';
import { AppManagementService } from './app-management.service';

function build(app: Record<string, unknown>) {
  const kubernetes = {
    mergePatchObject: jest.fn().mockResolvedValue(undefined),
    scaleWorkload: jest.fn().mockResolvedValue(undefined),
  };
  const applications = {
    update: jest.fn(),
    findById: jest.fn().mockResolvedValue(app),
    updateStatus: jest.fn(),
  };
  const service = new AppManagementService(
    {} as never,
    applications as never,
    { createAuditEvent: jest.fn() } as never,
    {} as never,
    kubernetes as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const internals = service as unknown as Record<string, jest.Mock>;
  internals.resolveAppAndKubeconfig = jest
    .fn()
    .mockResolvedValue({ app, kubeconfig: 'kc' });
  internals.getWorkloadOrThrow = jest
    .fn()
    .mockResolvedValue({ kind: 'Deployment', name: 'api' });
  internals.watchRollout = jest.fn();
  internals.buildRuntimeResponse = jest.fn().mockResolvedValue({});
  return { service, kubernetes };
}

const app = {
  id: 'a1',
  slug: 'api',
  k8sNamespace: 'ns',
  replicas: 3,
  scaling: { enabled: true, minReplicas: 2, maxReplicas: 5 },
};

describe('the number of copies while autoscaling is on', () => {
  it('refuses a fixed number and changes nothing', async () => {
    const { service, kubernetes } = build(app);
    await expect(
      service.updateReplicas('a1', { replicas: 8 }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(kubernetes.scaleWorkload).not.toHaveBeenCalled();
  });

  it('still goes to zero, and comes back inside the range', async () => {
    const { service, kubernetes } = build(app);
    await service.updateReplicas('a1', { replicas: 0 });
    expect(kubernetes.scaleWorkload.mock.calls[0][4]).toBe(0);

    const stopped = build({ ...app, replicas: 0 });
    await stopped.service.start('a1');
    expect(stopped.kubernetes.scaleWorkload.mock.calls[0][4]).toBe(2);
  });

  it('keeps a queue from waking an application that was stopped', async () => {
    const worker = {
      ...app,
      scaling: { enabled: true, queue: { min: 0, max: 3 } },
    };
    const { service, kubernetes } = build(worker);
    await service.stop('a1');
    await service.start('a1');
    expect(
      kubernetes.mergePatchObject.mock.calls.map(
        ([, patch]) =>
          patch.metadata.annotations['autoscaling.keda.sh/paused-replicas'],
      ),
    ).toEqual(['0', null]);
  });
});
