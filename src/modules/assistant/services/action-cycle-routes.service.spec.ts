import { hasTitle } from './action-title';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { MetadataScanner } from '@nestjs/core';
import { Controller, Get, Post } from '@nestjs/common';
import { ActionCycleRoutes } from './action-cycle-routes.service';
import { ActionCycle } from '../../action-cycle/action-cycle.decorator';
import { reachesActionCycle } from './action-cycle-reach';
import { ALL_TOOLS } from '../../mcp/tools/tool-registry';
import { OPERATOR_ACTIONS } from '../../operators/operator-tools';
import { FROM_TEMPORARY_INSTANCE_ASKS } from '../../backups/utils/last-backup.util';
import { SCOPE_TIER } from '../../mcp/constants/mcp-scopes';

@Controller()
class PausedController {
  @ActionCycle({
    action: 'POST /things/:id/deploy',
    bind: ['id'],
    sentence: 'deploy thing {id} whenever it asks',
    outcome: 'returned',
  })
  @Post(':id/deploy')
  deploy(): void {}

  @Get()
  list(): void {}
}

@Controller()
class PlainController {
  @Post()
  create(): void {}
}

@Controller()
class SometimesController {
  @ActionCycle({
    action: 'POST /backups/:id/restore',
    bind: ['id'],
    sentence: 'restore backup {id}',
    everyTime: { asks: () => false, only: true },
    outcome: 'returned',
  })
  @Post(':id/restore')
  restore(): void {}
}

function routesOf(...instances: object[]): ActionCycleRoutes {
  const discovery = {
    getControllers: () => instances.map((instance) => ({ instance })),
  };
  const service = new ActionCycleRoutes(
    discovery as never,
    new MetadataScanner(),
  );
  service.onModuleInit();
  return service;
}

describe('the shapes the action cycle pauses', () => {
  it('reads them off the decorations, and nothing else off the controller', () => {
    const routes = routesOf(new PausedController(), new PlainController());
    expect([...routes.known()]).toEqual(['POST /things/:id/deploy']);
  });

  it('answers the loop’s one question from what it found', () => {
    const routes = routesOf(new PausedController());
    expect(routes.reaches(['POST /things/:id/deploy'])).toBe(true);
    expect(routes.reaches(['POST /things/:id/restart'])).toBe(false);
    expect(routes.reaches(undefined)).toBe(false);
  });

  it('leaves out a route that stops only for some bodies: the chat would run the others unasked', () => {
    const routes = routesOf(new PausedController(), new SometimesController());
    expect([...routes.known()]).toEqual(['POST /things/:id/deploy']);
    expect(routes.reaches(['POST /backups/:id/restore'])).toBe(false);
  });

  it('finds nothing when nothing is decorated, and then pauses nothing', () => {
    const routes = routesOf(new PlainController());
    expect(routes.known().size).toBe(0);
    expect(routes.reaches(['POST /things/:id/deploy'])).toBe(false);
  });

  it('survives a controller wrapper with no instance behind it', () => {
    const discovery = { getControllers: () => [{ instance: undefined }] };
    const service = new ActionCycleRoutes(
      discovery as never,
      new MetadataScanner(),
    );
    expect(() => service.onModuleInit()).not.toThrow();
    expect(service.known().size).toBe(0);
  });
});

/**
 * The join, against the real two halves.
 *
 * Booting Nest here is not on — the controllers pull the Kubernetes client down
 * their tree — so the decorated shapes are read out of the controller sources
 * instead. That is a second parser and it is allowed to be one: it is not a
 * second source of truth, and what it catches is the failure that would
 * otherwise be silent. A route pattern renamed on either side does not break a
 * build and does not redden a test; it just quietly drops the tool out of the
 * predicate, and with it the request the person was supposed to read.
 */
describe('the tools whose request the chat can show', () => {
  const controllers = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return controllers(path);
      return entry.name.endsWith('.controller.ts') ? [path] : [];
    });

  const declared = new Set<string>();
  const sometimes = new Set<string>();
  for (const file of controllers(join(__dirname, '..', '..'))) {
    const source = readFileSync(file, 'utf8');
    for (const block of source.split('@ActionCycle({').slice(1)) {
      const action = /^[^']*action:[^']*'([^']+)'/.exec(block);
      if (!action) continue;
      const decl = block.slice(0, block.indexOf('\n  })'));
      const only =
        /only: true/.test(decl) ||
        /everyTime: FROM_TEMPORARY_INSTANCE_ASKS/.test(decl);
      (only ? sometimes : declared).add(action[1]);
    }
  }

  it('knows the routes that stop only for some bodies', () => {
    expect(FROM_TEMPORARY_INSTANCE_ASKS.only).toBe(true);
    expect([...sometimes].sort((a, b) => a.localeCompare(b))).toEqual([
      'DELETE /projects/:id',
      'POST /backup-artifacts/:id/restore-database',
      'POST /catalog/:slug/install',
      'POST /catalog/install-from-yaml',
      'POST /restore-jobs',
    ]);
  });

  it('found the decorations at all', () => {
    expect(declared.size).toBeGreaterThan(10);
  });

  it.each([
    'app_deploy',
    'app_restart',
    'app_start',
    'app_scale',
    'app_autoscale',
    'app_rollback',
    'cluster_create',
    'cluster_node_remove',
    'cluster_power',
    'cluster_storage_expand',
    'cluster_autoscale_set',
    'cluster_firewall_enable',
    'cluster_host_firewall_set',
    'platform_component_redeploy',
    'dns_issuer_configure',
    'san_certificate_create',
    'mail_domain_publish',
  ])('%s carries the cycle’s request into the chat’s card', (name) => {
    const tool = ALL_TOOLS.find((t) => t.name === name);
    expect(tool).toBeDefined();
    expect(reachesActionCycle(tool?.routes, declared)).toBe(true);
  });

  /**
   * The census, and it is the point of this file rather than a flourish.
   *
   * A control is measured by counting **where it is applied**, not by proving
   * that it works — the cycle's own tests were green through the whole period
   * in which it stood on seven routes. So: every write and destructive tool in
   * the registry, sorted into the two piles, every time this suite runs.
   *
   * At the time of writing: **47 write/destructive tools, 32 inside the cycle,
   * 15 outside it.** For those 15 a coding agent meets nothing at all, and the
   * chat's own tier confirmation is the only question asked — which is the half
   * of the assimilation that no lane inside the assistant can close, because
   * closing it means decorating controllers.
   *
   * Asserted as inclusions and not as equalities, on purpose: another round
   * decorating one of these routes moves a name from the second list to the
   * first and must not redden anything. What reddens is the two things that
   * would be silent — a **new** write tool published outside the cycle, and a
   * decoration **removed** from one that is inside it.
   */
  const tiered = (name: string) =>
    SCOPE_TIER[ALL_TOOLS.find((t) => t.name === name)!.scope];

  const writeTier = ALL_TOOLS.filter(
    (t) =>
      SCOPE_TIER[t.scope] === 'write' || SCOPE_TIER[t.scope] === 'destructive',
  );

  /**
   * Write-tier scope, every declared route a GET: it hands over, it does not
   * write.
   *
   * The tier is read off the scope, and a scope is chosen to clear the
   * *route's* permission — so a tool that only looks can still need a write
   * scope to be allowed to look. `user_invite_request` is the first: listing
   * the accounts on this instance is gated on `iam:assign-role`, which only
   * `mcp:iam:write` carries, and the tool's entire purpose is that the
   * invitation is issued by a person and not by it.
   *
   * Excluded by what it declares rather than by name, so the exclusion cannot
   * rot: the day one of these grows a POST it rejoins the pile and this suite
   * says so.
   */
  const handsOverOnly = writeTier.filter((t) =>
    (t.routes ?? []).every((r) => r.startsWith('GET ')),
  );
  const writeTools = writeTier.filter((t) => !handsOverOnly.includes(t));
  const sorted = () => {
    const inside: string[] = [];
    const outside: string[] = [];
    for (const tool of writeTools) {
      (reachesActionCycle(tool.routes, declared) ? inside : outside).push(
        tool.name,
      );
    }
    const byName = (a: string, b: string) => a.localeCompare(b);
    return {
      inside: [...inside].sort(byName),
      outside: [...outside].sort(byName),
    };
  };

  /** Every write tool the cycle governs today. Losing one of these is a regression. */
  const GOVERNED = [
    'app_autoscale',
    'app_crash_apply',
    'app_resource_proposal_apply',
    'app_restart',
    'app_rollback',
    'app_scale',
    'app_set_resources',
    'app_start',
    'access_grant_add',
    'access_grant_remove',
    'access_request_decide',
    // Changes what Flui asks for, never what exists; an agent still needs a
    // person's word before it decides an application goes without backups.
    'app_backup_skip',
    'app_delete',
    'app_deploy',
    'app_deploy_from_yaml',
    'app_rollback',
    'app_stop',
    'app_uninstall',
    'backup_policy_pause',
    'backup_velero_uninstall',
    'cluster_autoscale_set',
    'cluster_create',
    'cluster_firewall_enable',
    'cluster_host_firewall_set',
    'cluster_node_remove',
    'cluster_node_resize',
    'cluster_node_uncordon',
    'cluster_power',
    'cluster_storage_expand',
    'control_restore_apps',
    'dns_issuer_configure',
    'dns_wildcard_publish',
    'gateway_route_remove',
    'gateway_set_policy',
    'mail_domain_publish',
    'migrate_db',
    'migrate_full',
    'migration_abort',
    'migration_cutover',
    'migration_destroy_source',
    'platform_component_redeploy',
    'repo_connect',
    // Writes a branch and a commit into somebody's repository and spends
    // its Actions minutes. The repository is the path parameter here, so
    // unlike `repo_connect` this one can be conceded per repository.
    'repo_map_apply',
    'san_certificate_create',
    // A scaling group is not a node, it is the standing figure a cluster may
    // grow and spend to unattended — which is the class of thing the cycle
    // exists for even though nothing is bought at the moment it is written.
    'scaling_group_set',
    'schedule_delete',
  ];

  /**
   * Every write tool the cycle does **not** govern today — what is left of the
   * open half of decision 180, named so it can be counted instead of
   * rediscovered.
   *
   * The pairs this list makes are now the eleven decision 180 named and no
   * more: `app_stop` is inside and `app_start` is not, `backup_policy_pause` is
   * inside and `backup_policy_resume` is not, `migrate_db` and `migrate_full`
   * are inside and `migrate_app` is not, `gateway_set_policy` is inside and
   * `gateway_route_add` is not. Those asymmetries are what the decision asked
   * for and not a rule anybody has written down yet — which is the argument for
   * counting them here rather than reasoning about them from the names.
   */
  const UNGOVERNED = [
    // Asks; nothing opens until somebody approves it, and approving is in the cycle.
    'access_request_create',
    'app_auto_deploy',
    // Adds a backup to a deploy, or stops adding one; the backups already
    // taken and the policies behind them are untouched either way.
    'app_backup_before_deploy',
    'app_deferred_cancel',
    'app_identity_connect',
    'app_identity_disconnect',
    'app_install',
    'app_install_finish',
    'app_maintenance_set',
    'app_messaging_connect',
    'app_messaging_disconnect',
    'app_messaging_scale',
    'app_queue_create',
    'app_reconcile',
    'app_resource_proposal_defer',
    'app_variable_request',
    'app_variable_set',
    'backup_destination_set_cost',
    'backup_policy_resume',
    'backup_restore_database',
    'backup_run',
    // Neither deletes data: the switch changes where the data comes from, and
    // a cancel keeps what was copied.
    'db_import_cancel',
    'db_import_switch',
    'gateway_route_add',
    'gateway_route_sync',
    'identity_user_block',
    'identity_user_invite',
    'identity_user_invite_resend',
    'migrate_app',
    'platform_install_values_plan',
    'platform_update_plan',
    'schedule_create',
    'schedule_resume',
    'schedule_suspend',
    'schedule_trigger',
    'schedule_update',
    // Changes nothing: whoever asks can already open those addresses.
    'stack_instance_open_addresses',
  ];

  it('counts every write the registry publishes, on both sides of the line', () => {
    const { inside, outside } = sorted();
    expect(inside.length + outside.length).toBe(writeTools.length);
    expect(inside.length + outside.length + handsOverOnly.length).toBe(
      writeTier.length,
    );
    expect(writeTools.length).toBeGreaterThan(40);
    // Every tool answers the question — none is left out for want of a route.
    expect(writeTier.filter((t) => !t.routes?.length)).toEqual([]);
  });

  /**
   * Named so the exclusion is a list somebody reads, not a filter nobody sees.
   * A second entry appearing here is worth a look; a genuine write appearing
   * here would mean its declared routes are wrong.
   */
  it('excludes only the hand-offs that declare nothing but reads', () => {
    expect(handsOverOnly.map((t) => t.name).sort()).toEqual([
      // A read, at the scope of the only people whose route answers it.
      'stack_instance_limits_get',
      'user_invite_request',
    ]);
  });

  it('has a title in words for every write the cycle has no sentence for', () => {
    const silent = [...sorted().outside, 'user_invite_request'];
    expect(silent.filter((name) => !hasTitle(name))).toEqual([]);
  });

  it('never loses a write the cycle already governs', () => {
    expect(sorted().inside).toEqual(expect.arrayContaining(GOVERNED));
  });

  it('asks a person for every change an Operator can propose', () => {
    const tools = OPERATOR_ACTIONS.flatMap((action) => action.tools);
    expect(tools.length).toBeGreaterThan(4);
    expect(sorted().inside).toEqual(expect.arrayContaining(tools));
  });

  it('publishes no write outside the cycle that is not named here', () => {
    // The one that would otherwise be silent: a new write tool lands, the
    // coding agent meets nothing on it, and no build and no test says so.
    expect(UNGOVERNED).toEqual(expect.arrayContaining(sorted().outside));
  });

  it('sorts destructive tools no differently from the rest', () => {
    // Stated because it is tempting to assume otherwise: being destructive does
    // not put a tool inside the cycle, and being inside does not require it.
    expect(tiered('app_delete')).toBe('destructive');
    expect(tiered('app_install')).toBe('write');
    expect(sorted().inside).toContain('app_delete');
    expect(sorted().outside).toContain('app_install');
  });

  /**
   * The other side of the same line. `app_install` writes and is not inside the
   * cycle, so the chat keeps its own card for it — and, because the predicate
   * says no, must not answer a request on the person's behalf either.
   */
  it.each(['app_install', 'schedule_create', 'backup_restore_database'])(
    '%s stays with the chat’s own confirmation',
    (name) => {
      const tool = ALL_TOOLS.find((t) => t.name === name);
      expect(tool).toBeDefined();
      expect(reachesActionCycle(tool?.routes, declared)).toBe(false);
    },
  );
});
