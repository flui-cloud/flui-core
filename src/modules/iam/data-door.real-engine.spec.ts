jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ExecutionContext, ForbiddenException, Type } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from './guards/permissions.guard';
import { PolicyEngineService } from './services/policy-engine.service';
import { IamRoleBindingEntity } from './entities/iam-role-binding.entity';
import { IAM_ROLE } from './constants/iam-roles';
import { IAM_PERMISSION } from './constants/iam-permissions';
import { ClustersController } from '../infrastructure/clusters/clusters.controller';
import { BackupArtifactsController } from '../backups/controllers/backup-artifacts.controller';
import { ServerMetricsController } from '../observability/controllers/server-metrics.controller';
import { PodDebugController } from '../scaling/controllers/pod-debug.controller';

type Binding = Pick<
  IamRoleBindingEntity,
  | 'principalType'
  | 'principalRef'
  | 'role'
  | 'scopeType'
  | 'scopeRef'
  | 'selector'
>;

const grant = (role: string, reach: Partial<Binding>): Binding => ({
  principalType: 'user',
  principalRef: 'op@x',
  role: role as Binding['role'],
  scopeType: 'global',
  scopeRef: null,
  selector: null,
  ...reach,
});

const engineWith = (rows: Binding[]) =>
  new PolicyEngineService(
    {
      createQueryBuilder: () => {
        const qb: Record<string, unknown> = {};
        qb.where = () => qb;
        qb.orWhere = () => qb;
        qb.getMany = async () => rows;
        return qb;
      },
    } as never,
    { find: async () => [] } as never,
  );

const context = (
  controller: Type<unknown>,
  method: string,
  params: Record<string, string> = {},
) =>
  ({
    getHandler: () => (controller.prototype as Record<string, unknown>)[method],
    getClass: () => controller,
    switchToHttp: () => ({
      getRequest: () => ({
        method: 'GET',
        params,
        user: { userId: 'op', email: 'op@x', roles: {}, isAdmin: false },
      }),
    }),
  }) as unknown as ExecutionContext;

const passes = (
  rows: Binding[],
  controller: Type<unknown>,
  method: string,
  params?: Record<string, string>,
) =>
  new PermissionsGuard(new Reflector(), engineWith(rows) as never).canActivate(
    context(controller, method, params),
  );

describe('data doors against the real policy engine', () => {
  const onOneApp = [
    grant(IAM_ROLE.VIEWER, {
      scopeType: 'selector',
      selector: { slugs: ['shop-api'], clusterId: 'c1' },
    }),
  ];
  const onOneProject = [
    grant(IAM_ROLE.VIEWER, {
      scopeType: 'selector',
      selector: { project: 'shop' },
    }),
  ];
  const onClusterC1 = [
    grant(IAM_ROLE.VIEWER, { scopeType: 'cluster', scopeRef: 'c1' }),
  ];
  const everywhere = [grant(IAM_ROLE.VIEWER, {})];
  const platformOperator = [grant(IAM_ROLE.PLATFORM_OPERATOR, {})];

  it('an application or project grant opens the application door and nothing wider', async () => {
    for (const rows of [onOneApp, onOneProject]) {
      await expect(
        passes(rows, PodDebugController, 'listPods', { id: 'app-1' }),
      ).resolves.toBe(true);
      await expect(
        passes(rows, ServerMetricsController, 'getClusterLogs', {
          clusterId: 'c1',
        }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        passes(rows, BackupArtifactsController, 'list'),
      ).rejects.toThrow(
        `Missing required permission: ${IAM_PERMISSION.DATA_ACCESS}`,
      );
    }
  });

  it('a cluster grant opens that cluster and no other, and nothing across the installation', async () => {
    await expect(
      passes(onClusterC1, ServerMetricsController, 'getClusterLogs', {
        clusterId: 'c1',
      }),
    ).resolves.toBe(true);
    await expect(
      passes(onClusterC1, ServerMetricsController, 'getClusterLogs', {
        clusterId: 'c2',
      }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      passes(onClusterC1, BackupArtifactsController, 'list'),
    ).rejects.toThrow(ForbiddenException);
  });

  it('a grant over the whole installation opens every door', async () => {
    await expect(
      passes(everywhere, BackupArtifactsController, 'list'),
    ).resolves.toBe(true);
    await expect(
      passes(everywhere, ServerMetricsController, 'getClusterLogs', {
        clusterId: 'c2',
      }),
    ).resolves.toBe(true);
  });

  it('runs the machines without reaching their data', async () => {
    await expect(
      passes(platformOperator, ClustersController, 'recoverAccess', {
        id: 'c1',
      }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      passes(platformOperator, BackupArtifactsController, 'list'),
    ).rejects.toThrow(ForbiddenException);
  });
});
