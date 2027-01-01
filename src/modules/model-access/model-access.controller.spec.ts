jest.mock('@kubernetes/client-node', () => ({}));

import { ForbiddenException } from '@nestjs/common';
import { ModelAccessController } from './model-access.controller';

describe('the models of a cluster, for who manages another one', () => {
  const access = {
    onCluster: jest.fn(async () => []),
    months: jest.fn(async () => new Map()),
    removeGateway: jest.fn(),
  };
  const policy = {
    check: jest.fn(
      async (_: unknown, __: string, on?: { clusterId?: string }) =>
        on?.clusterId === 'mine',
    ),
  };
  const controller = new ModelAccessController(
    access as never,
    { of: async () => null } as never,
    { offered: async () => [], withheld: async () => [] } as never,
    policy as never,
  );
  const asked = { user: { userId: 'u1' } } as never;

  it('are neither listed nor taken down', async () => {
    await expect(controller.ofCluster('other', asked)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(controller.removeGateway('other', asked)).rejects.toThrow(
      ForbiddenException,
    );
    expect(access.onCluster).not.toHaveBeenCalled();
    expect(access.removeGateway).not.toHaveBeenCalled();
  });

  it('are there on the cluster they manage', async () => {
    await expect(controller.ofCluster('mine', asked)).resolves.toMatchObject({
      gateway: 'none',
      applications: [],
    });
  });
});
