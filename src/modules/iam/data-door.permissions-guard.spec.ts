jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ExecutionContext, ForbiddenException, Type } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from './guards/permissions.guard';
import { IAM_PERMISSION } from './constants/iam-permissions';
import { ResourceAttributes } from './interfaces/iam.types';
import { ServersController } from '../infrastructure/servers/servers.controller';
import { ClustersController } from '../infrastructure/clusters/clusters.controller';
import { BackupArtifactsController } from '../backups/controllers/backup-artifacts.controller';
import { ServerMetricsController } from '../observability/controllers/server-metrics.controller';
import { PodDebugController } from '../scaling/controllers/pod-debug.controller';

interface Grant {
  permission: string;
  clusterId?: string;
  slug?: string;
}

/**
 * The policy engine's own answer, kept to what the guard relies on: a grant
 * scoped to something holds "somewhere" when no resource is named, and on a
 * resource only when it matches.
 */
const engine = (global: string[], scoped: Grant[] = []) => {
  const applies = (g: Grant, r?: ResourceAttributes) =>
    !r ||
    (g.clusterId ? r.clusterId === g.clusterId : !!g.slug && r.slug === g.slug);
  const check = jest.fn(
    async (_p: unknown, action: string, r?: ResourceAttributes) =>
      global.includes(action) ||
      scoped.some((g) => g.permission === action && applies(g, r)),
  );
  const resolveAccess = jest.fn(async () => ({
    isAdmin: false,
    globalPermissions: new Set(global),
    scopedGrants: [],
  }));
  return { check, resolveAccess };
};

const OPERATOR = [
  IAM_PERMISSION.APP_READ,
  IAM_PERMISSION.CLUSTER_READ,
  IAM_PERMISSION.CLUSTER_MANAGE,
];

describe('PermissionsGuard on a @DataDoor route', () => {
  const context = (
    controller: Type<unknown>,
    method: string,
    params: Record<string, string> = {},
  ) =>
    ({
      getHandler: () =>
        (controller.prototype as Record<string, unknown>)[method],
      getClass: () => controller,
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'GET',
          params,
          user: { userId: 'op', email: 'op@x', roles: {}, isAdmin: false },
        }),
      }),
    }) as unknown as ExecutionContext;

  const guard = (policy: ReturnType<typeof engine>) =>
    new PermissionsGuard(new Reflector(), policy as never);

  it('refuses a principal holding cluster:manage but not data:access', async () => {
    const policy = engine(OPERATOR);

    await expect(
      guard(policy).canActivate(
        context(ClustersController, 'recoverAccess', { id: 'c1' }),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(policy.check).toHaveBeenCalledWith(
      expect.anything(),
      IAM_PERMISSION.CLUSTER_MANAGE,
    );
  });

  it('refuses the same principal at a door that asks nothing else', async () => {
    await expect(
      guard(engine(OPERATOR)).canActivate(
        context(BackupArtifactsController, 'list'),
      ),
    ).rejects.toThrow('Missing required permission: data:access');
  });

  it('lets through a principal holding data:access everywhere', async () => {
    const policy = engine([...OPERATOR, IAM_PERMISSION.DATA_ACCESS]);

    await expect(
      guard(policy).canActivate(
        context(ClustersController, 'recoverAccess', { id: 'c1' }),
      ),
    ).resolves.toBe(true);
  });

  it('does not open an installation door to data:access granted on one application', async () => {
    const policy = engine(OPERATOR, [
      { permission: IAM_PERMISSION.DATA_ACCESS, slug: 'shop' },
    ]);

    await expect(
      guard(policy).canActivate(
        context(ClustersController, 'recoverAccess', { id: 'c1' }),
      ),
    ).rejects.toThrow('Missing required permission: data:access');
    await expect(
      guard(policy).canActivate(context(BackupArtifactsController, 'list')),
    ).rejects.toThrow(ForbiddenException);
  });

  it('leaves an application door to the guard that knows the application', async () => {
    const policy = engine(OPERATOR, [
      { permission: IAM_PERMISSION.DATA_ACCESS, slug: 'shop' },
    ]);

    await expect(
      guard(policy).canActivate(
        context(PodDebugController, 'listPods', { id: 'app-1' }),
      ),
    ).resolves.toBe(true);
  });

  it('answers a door on a cluster for that cluster only', async () => {
    const policy = engine(OPERATOR, [
      { permission: IAM_PERMISSION.DATA_ACCESS, clusterId: 'c1' },
    ]);

    await expect(
      guard(policy).canActivate(
        context(ServerMetricsController, 'getClusterLogs', { clusterId: 'c1' }),
      ),
    ).resolves.toBe(true);
    await expect(
      guard(policy).canActivate(
        context(ServerMetricsController, 'getClusterLogs', { clusterId: 'c2' }),
      ),
    ).rejects.toThrow('Missing required permission: data:access');
    expect(policy.check).toHaveBeenCalledWith(
      expect.anything(),
      IAM_PERMISSION.DATA_ACCESS,
      { clusterId: 'c2' },
    );
  });

  it('asks nothing new on a route that is not a door', async () => {
    const policy = engine(OPERATOR);

    await expect(
      guard(policy).canActivate(context(ServersController, 'deleteServer')),
    ).resolves.toBe(true);
    expect(policy.check).not.toHaveBeenCalledWith(
      expect.anything(),
      IAM_PERMISSION.DATA_ACCESS,
    );
    expect(policy.resolveAccess).not.toHaveBeenCalled();
  });
});
