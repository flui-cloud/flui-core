import { RequestMethod, Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';

/**
 * How a route keeps a key limited to temporary instances to them.
 *
 * - `application`: the application it names is asked about by `AppAccessGuard`
 *   or `AppOwnershipGuard`, which refuse one that is not in an instance.
 * - `handler`: the handler asks the same about what it finds.
 * - `nothing`: it changes nothing permanent.
 */
export type InstanceKeyReach = 'application' | 'handler' | 'nothing';

const routes = (
  reach: InstanceKeyReach,
  names: string[],
): [string, InstanceKeyReach][] => names.map((name) => [name, reach]);

const consoleRoutes = (area: string, names: string[]): string[] =>
  names.map((name) => `POST /applications/:id/${area}/${name}`);

/**
 * Every route that writes and is open to a key limited to temporary instances.
 * One that is not here is refused to it, so a new route starts out refused.
 *
 * Left out on purpose, although they name an application: what restores or
 * exports a backup, what commits to the repository or changes its settings,
 * and what connects to an identity or messaging service. Each reaches something
 * the permanent applications use too.
 */
export const INSTANCE_KEY_ROUTES: Readonly<Record<string, InstanceKeyReach>> =
  Object.fromEntries([
    ...routes('application', [
      'PATCH /applications/:id',
      'DELETE /applications/:id',
      'DELETE /applications/:id/install',
      'POST /applications/:id/deploy',
      'POST /applications/:id/rollback',
      'POST /applications/:id/stop',
      'POST /applications/:id/start',
      'POST /applications/:id/reconcile',
      'POST /applications/:applicationId/build',
      'POST /applications/:applicationId/builds/:buildId/deploy',
      'POST /image-registry/apps/:appId/ghcr/:tag/deploy',
      'PATCH /applications/:appId/resources',
      'POST /applications/:appId/resources/consequence',
      'POST /applications/:appId/resources/proposal/apply',
      'POST /applications/:appId/resources/proposal/defer',
      'PATCH /applications/:appId/replicas',
      'PUT /applications/:appId/autoscaling',
      'POST /applications/:appId/restart',
      'PUT /variables/applications/:appId',
      'POST /applications/:id/crash-diagnoses/:diagnosisId/dismiss',
      'POST /applications/:id/crash-diagnoses/:diagnosisId/apply',
      'POST /applications/:id/gateway/routes',
      'PATCH /applications/:id/gateway/routes/:endpointId',
      'DELETE /applications/:id/gateway/routes/:endpointId',
      'POST /applications/:id/gateway/routes/:endpointId/reconcile',
      'POST /applications/:id/schedules',
      'PATCH /applications/:id/schedules/:name',
      'DELETE /applications/:id/schedules/:name',
      'POST /applications/:id/schedules/:name/trigger',
      'POST /applications/:id/snapshots',
      'DELETE /applications/:id/snapshots/:snapshotId',
      'POST /applications/:id/snapshots/:snapshotId/restore',
      'POST /applications/:id/volumes/:volumeName/resize',
      'DELETE /applications/:id/volumes/spare/:name',
      'POST /applications/:id/db/pooler/clients/:clientId/close',
      'POST /applications/:id/db/sessions/:pid/cancel',
      'POST /applications/:id/db/sessions/:pid/terminate',
      ...consoleRoutes('db', ['query', 'assist']),
      ...consoleRoutes('cache', ['get', 'set', 'delete', 'flush']),
      ...consoleRoutes('doc', [
        'collections',
        'documents',
        'fields',
        'command',
        'shell',
        'assist',
      ]),
      ...consoleRoutes('fulltext', ['search', 'raw', 'assist', 'assist-raw']),
      ...consoleRoutes('kafka', ['run', 'assist']),
      ...consoleRoutes('kv', ['keys', 'value', 'command', 'assist']),
      ...consoleRoutes('messaging', ['publish', 'peek', 'streams']),
      'DELETE /applications/:id/messaging/streams/:name',
      ...consoleRoutes('object-store', [
        'buckets',
        'buckets/policy',
        'objects',
        'object/head',
        'delete',
        'upload',
        'download',
        'share',
        'shares/:shareId/revoke',
      ]),
      'DELETE /applications/:id/object-store/buckets/:bucket',
      ...consoleRoutes('search', [
        'assist',
        'assist-raw',
        'mapping',
        'query',
        'count',
        'raw',
      ]),
      ...consoleRoutes('secrets', [
        'list',
        'read',
        'write',
        'undelete',
        'delete',
      ]),
    ]),
    ...routes('handler', [
      'POST /applications/builds/:buildId/cancel',
      'POST /applications/builds/:buildId/refresh',
      'POST /clusters/:clusterId/endpoints',
      'PUT /endpoints/:id',
      'DELETE /endpoints/:id',
      'POST /endpoints/:id/reconcile',
      'DELETE /catalog/installs/:id',
      'POST /auth/api-keys',
      'DELETE /auth/api-keys/:id',
      'ALL /authz/gateway',
      'ALL /authz/gateway/:endpointId',
      'POST /authz/gateway/:endpointId/decide',
      'ALL /authz/internal-app',
    ]),
    ...routes('nothing', [
      'POST /applications/manifest/validate',
      'POST /catalog/validate',
      'POST /catalog/:slug/capacity-preview',
      'POST /mcp',
      'POST /auth/agent-skill/check-in',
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
    ]),
  ]);

/**
 * Reads closed to such a key although nothing else refuses them: who receives
 * the mail this installation sends, who asked for what access, and what belongs
 * to the person who made the key.
 */
export const INSTANCE_KEY_CLOSED_READS: ReadonlySet<string> = new Set([
  'GET /mail/events',
  'GET /iam/access-requests',
  'GET /account/emails',
  'GET /account/notifications',
  'GET /account/notifications/choices',
  'GET /account/notifications/choices/:about/:id',
  'GET /account/notifications/topics',
  'GET /account/sessions',
  'GET /assistant/v1/conversations',
  'GET /assistant/v1/conversations/:id',
  'GET /inbox',
  'GET /inbox/:id',
  'GET /inbox/counts',
  'GET /operators',
  'GET /operators/:id/applications',
  'GET /operators/options',
  'GET /operators/runs',
  'GET /operators/runs/:id',
  'GET /workspaces',
  'GET /workspaces/:id',
  'GET /workspaces/:id/agents',
  'GET /workspaces/:id/chats',
  'GET /workspaces/:id/folders',
  'GET /workspaces/:id/jobs',
  'GET /workspaces/:id/jobs/runs',
  'GET /workspaces/all',
  'GET /workspaces/backups',
  'GET /workspaces/backups/destinations',
  'GET /workspaces/options',
]);

/** The verb and path of a handler as its decorators declare them, or null when they do not. */
export function routeOf(
  handler: unknown,
  controller: Type<unknown>,
): string | null {
  if (typeof handler !== 'function' || typeof controller !== 'function') {
    return null;
  }
  const base = Reflect.getMetadata(PATH_METADATA, controller);
  const path = Reflect.getMetadata(PATH_METADATA, handler);
  const verb = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler)];
  if (typeof base !== 'string' || typeof path !== 'string' || !verb) {
    return null;
  }
  return `${verb} ${`/${base}/${path}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1')}`;
}
