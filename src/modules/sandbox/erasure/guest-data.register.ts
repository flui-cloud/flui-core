/** Which value names the row: an application of the guest, or the guest. */
export type GuestDataKey = 'application' | 'user' | 'email';

export interface GuestDataRule {
  table: string;
  column: string;
  by: GuestDataKey;
  /** A JSON array of ids rather than one id. */
  list?: boolean;
  /** A JSON object that may name the guest in any of its values. */
  mentions?: boolean;
  /** Rows of another table that point at the ones deleted here. */
  children?: { table: string; column: string }[];
  /** Keep the row and empty these columns, where the row itself is still needed. */
  blank?: string[];
}

/**
 * Everything the platform's own database keeps about a guest, and how it goes.
 * Rules by application run when a space is taken apart, the others when the
 * account is deleted. A test compares this list with every table that names a
 * person or an application, so a new one cannot be forgotten.
 */
export const GUEST_DATA: readonly GuestDataRule[] = [
  {
    table: 'catalog_installs',
    column: 'applicationIds',
    by: 'application',
    list: true,
  },
  { table: 'alert_events', column: 'applicationId', by: 'application' },
  { table: 'app_builds', column: 'applicationId', by: 'application' },
  { table: 'app_identity_links', column: 'applicationId', by: 'application' },
  { table: 'app_migrations', column: 'srcAppId', by: 'application' },
  { table: 'app_resources', column: 'applicationId', by: 'application' },
  { table: 'app_revisions', column: 'applicationId', by: 'application' },
  { table: 'application_services', column: 'applicationId', by: 'application' },
  {
    table: 'application_services',
    column: 'bbApplicationId',
    by: 'application',
  },
  { table: 'crash_diagnoses', column: 'applicationId', by: 'application' },
  { table: 'db_imports', column: 'targetApplicationId', by: 'application' },
  { table: 'db_migrations', column: 'srcAppId', by: 'application' },
  { table: 'db_replication_links', column: 'srcAppId', by: 'application' },
  { table: 'deferred_actions', column: 'applicationId', by: 'application' },
  { table: 'full_migrations', column: 'appId', by: 'application' },
  { table: 'images', column: 'appId', by: 'application' },
  {
    table: 'infrastructure_operations',
    column: 'resourceId',
    by: 'application',
    children: [
      { table: 'infrastructure_operation_logs', column: 'operationId' },
    ],
  },
  { table: 'model_accesses', column: 'applicationId', by: 'application' },
  { table: 'nats_accounts', column: 'applicationId', by: 'application' },
  { table: 'object_store_shares', column: 'appId', by: 'application' },
  { table: 'preview_builds', column: 'applicationId', by: 'application' },
  { table: 'preview_workflows', column: 'applicationId', by: 'application' },
  { table: 'registry_credentials', column: 'applicationId', by: 'application' },
  { table: 'scheduled_jobs', column: 'applicationId', by: 'application' },

  { table: 'catalog_installs', column: 'userId', by: 'user' },
  { table: 'catalog_app_definitions', column: 'ownerUserId', by: 'user' },
  { table: 'action_proposals', column: 'ownerUserId', by: 'user' },
  { table: 'agent_commands', column: 'ownerUserId', by: 'user' },
  { table: 'agent_concessions', column: 'ownerUserId', by: 'user' },
  { table: 'agent_operator_runs', column: 'ownerUserId', by: 'user' },
  { table: 'agent_operators', column: 'ownerUserId', by: 'user' },
  { table: 'workspace_copies', column: 'ownerUserId', by: 'user' },
  { table: 'workspaces', column: 'ownerUserId', by: 'user' },
  { table: 'api_keys', column: 'userId', by: 'user' },
  { table: 'app_migrations', column: 'userId', by: 'user' },
  { table: 'assistant_message_logs', column: 'user_id', by: 'user' },
  { table: 'assistant_conversations', column: 'ownerUserId', by: 'user' },
  { table: 'inbox_items', column: 'recipientUserId', by: 'user' },
  { table: 'db_imports', column: 'userId', by: 'user' },
  { table: 'db_migrations', column: 'userId', by: 'user' },
  { table: 'deferred_actions', column: 'requestedBy', by: 'user' },
  { table: 'full_migrations', column: 'userId', by: 'user' },
  {
    table: 'github_app_installations',
    column: 'user_id',
    by: 'user',
    blank: ['user_id', 'installed_by_login'],
  },
  { table: 'github_app_manifest_states', column: 'flui_user_id', by: 'user' },
  { table: 'github_user_tokens', column: 'flui_user_id', by: 'user' },
  { table: 'inference_connections', column: 'owner_user_id', by: 'user' },
  {
    table: 'inference_usage_events',
    column: 'userId',
    by: 'user',
    blank: ['userId', 'ipHash'],
  },
  {
    table: 'infrastructure_operations',
    column: 'userId',
    by: 'user',
    children: [
      { table: 'infrastructure_operation_logs', column: 'operationId' },
    ],
  },
  { table: 'email_daily', column: 'userId', by: 'user' },
  { table: 'email_digest', column: 'userId', by: 'user' },
  { table: 'email_mutes', column: 'userId', by: 'user' },
  { table: 'mcp_tool_call_logs', column: 'user_id', by: 'user' },
  { table: 'notification_choices', column: 'userId', by: 'user' },
  { table: 'notification_settings', column: 'userId', by: 'user' },
  { table: 'notification_topics', column: 'userId', by: 'user' },
  { table: 'object_store_shares', column: 'ownerUserId', by: 'user' },
  { table: 'push_devices', column: 'userId', by: 'user' },
  { table: 'refresh_tokens', column: 'userId', by: 'user' },
  { table: 'web_sessions', column: 'userId', by: 'user' },
  { table: 'repositories', column: 'user_id', by: 'user' },
  { table: 'repository_credentials', column: 'user_id', by: 'user' },
  { table: 'sandbox_waitlist', column: 'userId', by: 'user' },
  {
    table: 'sandbox_tenants',
    column: 'userId',
    by: 'user',
    blank: ['userId', 'email', 'idpUserId', 'claimIpHash', 'lastError'],
  },
  {
    table: 'audit_events',
    column: 'userId',
    by: 'user',
    blank: ['userId', 'email', 'actorKeyId', 'target'],
  },
  {
    table: 'audit_events',
    column: 'target',
    by: 'user',
    mentions: true,
    blank: ['target'],
  },
  {
    table: 'audit_events',
    column: 'target',
    by: 'email',
    mentions: true,
    blank: ['target'],
  },
  { table: 'access_requests', column: 'requesterEmail', by: 'email' },
];

/** Tables that name a person or an application and are left alone, each with the reason. */
export const NOT_GUEST_DATA: Readonly<Record<string, string>> = {
  alert_destinations: 'Set by the people who run the installation.',
  app_endpoints:
    'Deleted with their DNS and routes when the space is taken apart.',
  app_identity_email_provider:
    'Belongs to an identity application, which a guest cannot install.',
  applications: 'Deleted when the space is taken apart.',
  backup_artifacts: 'A guest cannot create a backup.',
  backup_cluster_protections: 'A guest cannot create a backup.',
  backup_destinations: 'A guest cannot create a backup.',
  backup_kept_destinations: 'A guest cannot create a backup.',
  backup_jobs: 'A guest cannot create a backup.',
  backup_policies: 'A guest cannot create a backup.',
  restore_jobs: 'A guest cannot create a backup.',
  cluster_authz_installs: 'The installation, not a guest.',
  cluster_dns_zones: 'The address of whoever runs the installation.',
  cluster_firewalls: 'The installation, not a guest.',
  deployments: 'Declared in the code, never created in the database.',
  instances: 'Declared in the code, never created in the database.',
  demo_config: 'The application the operator picked for the migration demo.',
  github_integration_config: 'The installation’s own GitHub App.',
  iam_role_bindings: 'Detached before the account is deleted.',
  identity_console_state: 'Opened by an administrator only.',
  identity_email_sends:
    'Holds a fingerprint of the address, never the address.',
  infrastructure_cluster_nodes: 'The installation, not a guest.',
  infrastructure_firewalls: 'The installation, not a guest.',
  infrastructure_node_billable_intervals: 'The installation, not a guest.',
  infrastructure_servers: 'The installation, not a guest.',
  node_access_addresses: 'Addresses of administrators.',
  operating_context_entries: 'Written by the people who run the installation.',
  projects: 'Removed with the space and with the account.',
  provider_credentials: 'The installation, not a guest.',
  registry_settings: 'Changed by an administrator.',
  san_certificates: 'The installation, not a guest.',
  sandbox_removed_guests:
    'Holds a fingerprint of a deleted identity, for a week.',
  sandbox_trial_extensions:
    'Deleted with the trial once its retention is over.',
  sandbox_trials: 'Deleted once its retention is over.',
  sandbox_visitor_login_client: 'The entrance itself, not a person.',
  sandbox_visitor_pool: 'Prepared identities nobody has used.',
  sandbox_visitor_upgrades: 'Removed by the visitors’ own sweep.',
  sandbox_visitors: 'Removed by the visitors’ own sweep.',
  stack_instances: 'A guest cannot create one; it is removed at its deadline.',
  stacks: 'A guest cannot create a stack; one goes with its project.',
  users: 'Deleted last.',
  vnets: 'The installation, not a guest.',
  wg_links: 'The installation, not a guest.',
  wildcard_certificates: 'The installation, not a guest.',
};
