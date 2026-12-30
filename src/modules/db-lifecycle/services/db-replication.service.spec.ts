jest.mock('@kubernetes/client-node', () => ({}));

import { DbPodExecService } from './db-pod-exec.service';
import { DbReplicationService } from './db-replication.service';

const app = (
  id: string,
  stackInstanceId: string | null = null,
  cloning: object | null = null,
) => ({
  id,
  name: id,
  slug: id,
  clusterId: 'c',
  k8sNamespace: 'ns',
  stackInstanceId,
  stack: { cloning },
});

const setup = (...apps: ReturnType<typeof app>[]) => {
  const saved = jest.fn();
  const ran = jest.fn();
  const exec = new DbPodExecService(
    {
      findOne: async ({
        where,
        relations,
      }: {
        where: { id: string };
        relations?: { stack?: boolean };
      }) => {
        const found = apps.find((a) => a.id === where.id);
        return found
          ? { ...found, stack: relations?.stack ? found.stack : undefined }
          : null;
      },
    } as never,
    { findOne: async () => ({ id: 'c', kubeconfigEncrypted: 'k' }) } as never,
    { execInPod: ran } as never,
    { decrypt: () => 'k' } as never,
  );
  const service = new DbReplicationService(
    { create: (l: object) => l, save: saved } as never,
    { encrypt: () => 'e' } as never,
    exec,
    {} as never,
    {} as never,
  );
  return { service, saved, ran };
};

describe('copying one database into another', () => {
  it.each([
    ['out of', app('src', 'i1'), app('dst')],
    ['into', app('src'), app('dst', 'i1')],
  ])('is refused %s a temporary instance', async (_way, src, dst) => {
    const { service, saved, ran } = setup(src, dst);
    await expect(service.replicateTo('src', 'dst')).rejects.toMatchObject({
      response: { code: 'IN_TEMPORARY_INSTANCE' },
    });
    expect(saved).not.toHaveBeenCalled();
    expect(ran).not.toHaveBeenCalled();
  });

  const filling = { realData: {} };
  it.each([
    ['out of', app('src', null, filling), app('dst')],
    ['into', app('src'), app('dst', null, filling)],
  ])(
    'is refused %s a permanent copy that is still filled from its original',
    async (_way, src, dst) => {
      const { service, saved, ran } = setup(src, dst);
      await expect(service.replicateTo('src', 'dst')).rejects.toMatchObject({
        status: 409,
        response: { code: 'STACK_INSTANCE_REAL_DATA_NOT_READY' },
      });
      expect(saved).not.toHaveBeenCalled();
      expect(ran).not.toHaveBeenCalled();
    },
  );
});
