type Args = Record<string, unknown>;

/** What ids in a call stand for, where a lookup answered. */
export type Names = Partial<Record<keyof typeof NAMED_AT, string>>;

/** Where the name behind an id is read, for the ids a title tells. */
export const NAMED_AT = {
  targetClusterId: '/infrastructure/clusters',
  policyId: '/backup-policies',
};

const said = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';

/** What a person is asked to allow, where the action cycle has no sentence of its own. */
const TITLES: Record<
  string,
  (app: string, args: Args, names: Names) => string
> = {
  access_request_create: (_, a) => `Ask for access to one ${said(a.kind)}`,
  app_auto_deploy: (app, a) =>
    a.enabled
      ? `Release ${app} at every push`
      : `Stop releasing ${app} at every push`,
  app_backup_before_deploy: (app, a) =>
    a.enabled
      ? `Back up ${app} before every deploy`
      : `Stop backing up ${app} before a deploy`,
  app_deferred_cancel: (app) => `Cancel a planned action of ${app}`,
  app_deploy: (app) => `Redeploy ${app}`,
  app_identity_connect: (app) => `Let people sign in to ${app}`,
  app_identity_disconnect: (app) => `Take the sign-in away from ${app}`,
  app_install_finish: (app) => `Finish the setup of ${app}`,
  app_install: (_, a) => `Install ${said(a.displayName) || said(a.slug)}`,
  app_maintenance_set: (app) => `Change when ${app} may be updated`,
  app_messaging_connect: (app) => `Connect ${app} to messaging`,
  app_messaging_disconnect: (app) => `Disconnect ${app} from messaging`,
  app_messaging_scale: (app, a) =>
    a.off
      ? `Stop scaling ${app} on its queue`
      : `Scale ${app} on how long its queue is`,
  app_models_remove: (app) => `Take its AI models away from ${app}`,
  app_models_set: (app, a) =>
    `Let ${app} use ${Array.isArray(a.models) ? a.models.join(', ') : 'AI models'}`,
  app_queue_create: (app, a) => `Create the queue ${said(a.name)} for ${app}`,
  app_reconcile: (app) =>
    `Check ${app} against its settings and fix what it can`,
  app_resource_proposal_defer: (app) =>
    `Put off the resource advice for ${app}`,
  app_restart: (app) => `Restart ${app}`,
  app_scale: (app, a) => `Scale ${app} to ${said(a.replicas) || '?'} copies`,
  app_start: (app) => `Start ${app}`,
  app_stop: (app) => `Stop ${app}`,
  app_variable_request: (app, a) =>
    `Ask for the value of ${said(a.key)} in ${app}`,
  app_variable_set: (app, a) =>
    `Set ${Object.keys((a.variables as object) ?? {}).join(', ') || 'variables'} in ${app}`,
  backup_destination_set_cost: () => 'Change the price of a backup storage',
  backup_policy_resume: (_, __, names) =>
    `Resume the backup plan ${names.policyId ?? ''}`,
  backup_restore_database: (_, a) =>
    `Restore a backup into a new database, ${said(a.name)}`,
  backup_run: (_, __, names) =>
    names.policyId
      ? `Make a backup now with the plan ${names.policyId}`
      : 'Make a backup now',
  db_import_cancel: (app) => `Cancel the import into ${app}`,
  db_import_switch: (app) => `Switch ${app} to the imported data`,
  gateway_route_add: (app, a) =>
    `Open ${app} at ${said(a.host)}${said(a.path)}`,
  gateway_route_sync: (app) => `Write an address of ${app} again`,
  identity_user_block: (_, a) =>
    a.blocked ? 'Block a person from signing in' : 'Let a person sign in again',
  identity_user_invite: (_, a) => `Invite ${said(a.email)}`,
  identity_user_invite_resend: () => 'Send an invitation again',
  migrate_app: (app, _, names) =>
    `Move ${app} to ${names.targetClusterId ?? 'another cluster'}`,
  platform_install_values_plan: () => 'Prepare a change to the installation',
  platform_update_plan: () => 'Prepare an update of Flui',
  repo_connect: (_, a) => `Connect repository ${said(a.repository)}`,
  schedule_create: (app, a) => `Schedule ${said(a.name)} on ${app}`,
  schedule_resume: (app, a) => `Resume the schedule ${said(a.name)} of ${app}`,
  schedule_suspend: (app, a) => `Pause the schedule ${said(a.name)} of ${app}`,
  schedule_trigger: (app, a) => `Run ${said(a.name)} of ${app} now`,
  schedule_update: (app, a) => `Change the schedule ${said(a.name)} of ${app}`,
  stack_instance_open_addresses: () =>
    'Get what opens the addresses of a temporary instance',
  user_invite_request: (_, a) => `Prepare an invitation for ${said(a.email)}`,
};

export const hasTitle = (tool: string): boolean => tool in TITLES;

export function titleOf(
  tool: string,
  app: string | undefined,
  args: Args,
  names: Names = {},
) {
  const title = TITLES[tool]?.(app ?? 'an application', args, names);
  if (title) return title.replace(/\s+/g, ' ').trim();
  const words = tool.replaceAll('_', ' ');
  return app ? `${words} ${app}` : words;
}

/** The application a call is about, by the route it takes. */
export function applicationOf(
  routes: readonly string[] | undefined,
  args: Args,
): string | undefined {
  if (typeof args.srcAppId === 'string') return args.srcAppId;
  if (!routes?.some((r) => /\/applications\/:(id|appId)\b/.test(r))) {
    return undefined;
  }
  const id = args.id ?? args.applicationId;
  return typeof id === 'string' ? id : undefined;
}
