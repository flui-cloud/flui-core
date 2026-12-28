jest.mock('@kubernetes/client-node', () => ({}));

import {
  All,
  Controller,
  ExecutionContext,
  Get,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ALL_TOOLS } from '../mcp/tools/tool-registry';
import { INSTANCE_CEILING_CODE } from '../auth/utils/credential-ceiling.util';
import { ALWAYS_ASK_ACTIONS } from '../action-cycle/action-cycle.core';
import { DataDoor } from './decorators/data-door.decorator';
import { InstallationKeys } from './decorators/installation-keys.decorator';
import { RequirePermission } from './decorators/require-permission.decorator';
import { PermissionsGuard } from './guards/permissions.guard';
import { IAM_PERMISSION } from './constants/iam-permissions';
import {
  INSTANCE_KEY_CLOSED_READS,
  INSTANCE_KEY_ROUTES,
  routeOf,
} from './constants/instance-key-routes';
import { collectRoutes, RouteRecord } from './testing/route-census';

/**
 * A key limited to temporary instances changes nothing else. A route that
 * writes is refused to it unless it is listed in `INSTANCE_KEY_ROUTES`, so a new
 * route is refused until somebody lists it. Each one listed is asked about its application by a
 * guard (here) or by its handler (`instance-key-doors.spec.ts`), or changes
 * nothing permanent.
 */
const CHANGES_NOTHING = [
  'POST /applications/manifest/validate',
  'POST /catalog/validate',
  'POST /catalog/:slug/capacity-preview',
  // Every tool calls the API with the same key, so its own route decides.
  'POST /mcp',
  // Which instructions the holder of this key has read, on the key itself.
  'POST /auth/agent-skill/check-in',
  // They make, change and remove temporary instances, and nothing else.
  'POST /projects/:projectId/stacks/:stackId/instances/plan',
  'POST /projects/:projectId/stacks/:stackId/instances',
  'PATCH /projects/:projectId/stack-instances/:instanceId',
  'DELETE /projects/:projectId/stack-instances/:instanceId',
  'POST /projects/:projectId/stack-instances/:instanceId/retry',
  'POST /projects/:projectId/stack-instances/:instanceId/data/recreate',
  'POST /projects/:projectId/stack-instances/:instanceId/data/restore',
  'POST /projects/:projectId/stack-instances/:instanceId/sleep',
  'POST /projects/:projectId/stack-instances/:instanceId/wake',
  'POST /projects/:projectId/stack-instances/:instanceId/address-keys',
];

/** The agent tools that write and find an open route. Every other one that writes is refused. */
const USABLE_TOOLS = [
  'app_auto_deploy',
  'app_autoscale',
  'app_crash_apply',
  'app_delete',
  'app_deploy',
  'app_manifest_validate',
  'app_reconcile',
  'app_resource_proposal_apply',
  'app_resource_proposal_defer',
  'app_restart',
  'app_rollback',
  'app_scale',
  'app_set_resources',
  'app_start',
  'app_stop',
  'app_uninstall',
  'app_variable_request',
  'app_variable_set',
  'catalog_get_app',
  'db_pooler_client_close',
  'db_session_cancel',
  'db_session_terminate',
  'gateway_route_add',
  'gateway_route_remove',
  'gateway_route_sync',
  'gateway_set_policy',
  'get_started',
  'schedule_create',
  'schedule_delete',
  'schedule_resume',
  'schedule_suspend',
  'schedule_trigger',
  'schedule_update',
  'spec_validate',
  'stack_instance_create',
  'stack_instance_delete',
  'stack_instance_extend',
  'stack_instance_open_addresses',
  'stack_instance_plan',
  'stack_instance_recreate_data',
  'stack_instance_restore_data',
  'stack_instance_retry',
  'stack_instance_sleep',
  'stack_instance_update',
  'stack_instance_wake',
];

const ROUTES = collectRoutes();
const WRITES = ROUTES.filter((r) => r.method !== 'GET');
const nameOf = (r: RouteRecord) => `${r.method} ${r.path}`;
const byName = new Map(WRITES.map((r) => [nameOf(r), r]));
const KEY = {
  userId: 'u',
  email: 'ci@example.test',
  isAdmin: true,
  temporaryInstancesOnly: true,
};
const guard = new PermissionsGuard(new Reflector(), {
  check: async () => true,
  resolveAccess: async () => ({
    isAdmin: true,
    globalPermissions: new Set(),
    scopedGrants: [],
  }),
} as never);
const call = (
  target: new () => object,
  handler: string,
  method: string,
  user: object = KEY,
) =>
  guard.canActivate({
    getClass: () => target,
    getHandler: () => target.prototype[handler],
    switchToHttp: () => ({ getRequest: () => ({ user, method, params: {} }) }),
  } as unknown as ExecutionContext);
const refusal = { response: { code: INSTANCE_CEILING_CODE } };

@Controller('applications')
class Apps {
  @Post(':id/deploy') deploy() {}
  @Post(':id/something-new') somethingNew() {}
  @Get(':id') read() {}
  @RequirePermission(IAM_PERMISSION.APP_READ) @Get('list') list() {}
  @RequirePermission(IAM_PERMISSION.IAM_READ_ACCESS) @Get('people') people() {}
  @DataDoor() @Get('everything') everything() {}
  @DataDoor('application') @Get(':id/logs') logs() {}
  @InstallationKeys() @Get('keys') keys() {}
}
@Controller()
class Bare {
  @Post('mcp') @UseGuards() mcp() {}
  @Patch() root() {}
  @All('authz/gateway/:endpointId') relay() {}
  helper() {}
}

describe('the routes a key limited to temporary instances may write to', () => {
  it('are routes that exist', () => {
    const missing = Object.keys(INSTANCE_KEY_ROUTES).filter(
      (r) => !byName.has(r),
    );
    expect(missing).toEqual([]);
  });

  it('are each accounted for, one way only', () => {
    const under = (kind: string) =>
      Object.keys(INSTANCE_KEY_ROUTES)
        .filter((r) => INSTANCE_KEY_ROUTES[r] === kind)
        .sort();
    expect(under('nothing')).toEqual([...CHANGES_NOTHING].sort());
  });

  it('name their application where the guard that asks about it reads it', () => {
    for (const [name, kind] of Object.entries(INSTANCE_KEY_ROUTES)) {
      if (kind !== 'application') continue;
      const route = byName.get(name)!;
      expect(`${name} ${route.guards.join()}`).toMatch(
        /AppAccessGuard|AppOwnershipGuard/,
      );
      expect(name).toMatch(
        route.guards.some((g) => g.includes('AppOwnershipGuard'))
          ? /^\w+ \/applications\/:id(\/|$)/
          : /\/:(applicationId|appId|id)(\/|$)/,
      );
    }
  });

  it('never include a management section, a stack or the keys and people of the installation', () => {
    const listed = Object.keys(INSTANCE_KEY_ROUTES);
    expect(listed.filter((r) => byName.get(r)?.section)).toEqual([]);
    expect(
      listed.filter((r) =>
        / \/projects(\/:id|$)|\/stacks(\/(?!:stackId\/instances(\/|$))|$)|\/iam\//.test(
          r,
        ),
      ),
    ).toEqual([]);
    expect(listed.filter((r) => /restore-|(?:\/restore$)/.test(r))).toEqual([
      'POST /applications/:id/snapshots/:snapshotId/restore',
      'POST /projects/:projectId/stack-instances/:instanceId/data/restore',
    ]);
  });

  it('refuse every other route that writes, a new one included', () => {
    const closed = WRITES.filter(
      (r) => !r.isPublic && !INSTANCE_KEY_ROUTES[nameOf(r)],
    );
    expect(closed.length).toBeGreaterThan(380);
    for (const route of [
      // Its source may be an instance, and its destination never is.
      'POST /applications/:id/promote/:sourceId',
      'POST /applications/deploy-from-yaml',
      'POST /clusters/:clusterId/applications',
      'POST /catalog/:slug/install',
      'POST /catalog/installs/:id/connect',
      'DELETE /projects/:projectId/stacks/:stackId',
      'POST /projects/:projectId/stack-instances/:instanceId/abandon',
      'POST /projects/:projectId/stacks/:stackId/clone/from-production/plan',
      'POST /projects/:projectId/stacks/:stackId/clone/from-production',
      'POST /projects/:projectId/stacks/:stackId/cloning/retry-from-production/plan',
      'POST /projects/:projectId/stacks/:stackId/cloning/retry-from-production',
      'POST /projects/:projectId/stacks/:stackId/instances/from-production/plan',
      'POST /projects/:projectId/stacks/:stackId/instances/from-production',
      'POST /projects/:projectId/stack-instances/:instanceId/recreate-from-production/plan',
      'POST /projects/:projectId/stack-instances/:instanceId/recreate-from-production',
      'POST /restore-jobs',
      'PATCH /auth/api-keys/:id/projects',
      'PATCH /auth/api-keys/:id/temporary-instances',
      'POST /auth/oidc-session',
      'POST /authz/gateway/:endpointId/sso-code',
      'PUT /applications/:id/identity',
      'POST /applications/:id/db-backup/restore',
    ]) {
      expect([route, closed.map(nameOf).includes(route)]).toEqual([
        route,
        true,
      ]);
    }
  });

  it('leave every question to a person where there was one', () => {
    for (const action of ALWAYS_ASK_ACTIONS) {
      if (!INSTANCE_KEY_ROUTES[action]) continue;
      expect([action, byName.get(action)?.asks]).toEqual([action, true]);
    }
  });

  it('are all an agent tool can write through with such a key', () => {
    const plain = (route: string) => route.replace(/:[A-Za-z0-9_]+/g, ':x');
    const open = new Set(Object.keys(INSTANCE_KEY_ROUTES).map(plain));
    const writing = ALL_TOOLS.filter((t) =>
      (t.routes ?? []).some((r) => !r.startsWith('GET ')),
    );
    const usable = writing.filter((t) =>
      (t.routes ?? []).some((r) => !r.startsWith('GET ') && open.has(plain(r))),
    );
    expect(usable.map((t) => t.name).sort()).toEqual(USABLE_TOOLS);
    expect(ALL_TOOLS.filter((t) => !t.routes?.length)).toEqual([]);
  });
});

/**
 * What the check above never sees: a write open to everybody, and a read whose
 * route asks for no permission and has no guard. Each decides in its handler,
 * or answers what anybody signed in may know. The lists only get shorter: give
 * a new route a permission or a guard instead of adding it.
 */
describe('a route no permission or guard speaks for', () => {
  const known: { publicWrites: string[]; unguardedReads: string[] } =
    JSON.parse(
      readFileSync(join(__dirname, '__fixtures__', 'open-routes.json'), 'utf8'),
    );
  const names = (routes: RouteRecord[]) =>
    [...new Set(routes.map(nameOf))].sort();

  it('writes only where the list says so', () => {
    expect(names(WRITES.filter((r) => r.isPublic))).toEqual(known.publicWrites);
  });

  it('reads only where the list says so', () => {
    const speaks = (r: RouteRecord) =>
      r.permission ||
      r.section ||
      r.guards.some((guard) => guard !== 'JwtAuthGuard');
    expect(
      names(
        ROUTES.filter((r) => r.method === 'GET' && !r.isPublic && !speaks(r)),
      ),
    ).toEqual(known.unguardedReads);
  });

  it('is closed to a limited key where its read tells about other people', () => {
    const reads = new Set(names(ROUTES.filter((r) => r.method === 'GET')));
    expect([...INSTANCE_KEY_CLOSED_READS].filter((r) => !reads.has(r))).toEqual(
      [],
    );
  });
});

@Controller('mail')
class Mail {
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ) @Get('events') events() {}
}

describe('the guard every request passes', () => {
  it('reads the route the way the list spells it', () => {
    const of = (c: new () => object, h: string) => routeOf(c.prototype[h], c);
    expect(of(Apps, 'deploy')).toBe('POST /applications/:id/deploy');
    expect(of(Apps, 'read')).toBe('GET /applications/:id');
    expect(of(Bare, 'mcp')).toBe('POST /mcp');
    expect(of(Bare, 'root')).toBe('PATCH /');
    expect(of(Bare, 'relay')).toBe('ALL /authz/gateway/:endpointId');
    expect(of(Bare, 'helper')).toBeNull();
  });

  it.each([
    ['a write nobody listed', Apps, 'somethingNew', 'POST'],
    ['the data of the whole installation', Apps, 'everything', 'GET'],
    ['the keys of the installation', Apps, 'keys', 'GET'],
    ['who may do what', Apps, 'people', 'GET'],
    ['who receives the mail of the installation', Mail, 'events', 'GET'],
    ['a verb it does not know', Bare, 'helper', 'PROPFIND'],
  ])('refuses %s', async (_what, target, handler, method) => {
    await expect(call(target, handler, method)).rejects.toMatchObject(refusal);
    await expect(
      call(target, handler, method, { ...KEY, temporaryInstancesOnly: null }),
    ).resolves.toBe(true);
  });

  it.each([
    [
      'a write to an application, which the next guard asks about',
      Apps,
      'deploy',
      'POST',
    ],
    ['reading', Apps, 'read', 'GET'],
    ['reading behind a permission to read', Apps, 'list', 'GET'],
    [
      'the logs of one application, which the next guard asks about',
      Apps,
      'logs',
      'GET',
    ],
    ['MCP', Bare, 'mcp', 'POST'],
  ])('leaves open %s', async (_what, target, handler, method) => {
    await expect(call(target, handler, method)).resolves.toBe(true);
  });
});
