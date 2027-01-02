import { ALL_TOOLS } from './tool-registry';
import { McpToolContext, ToolDef, runTool } from './mcp-tool.util';
import { McpApiCaller } from '../services/mcp-api.client';
import { MCP_SCOPE } from '../constants/mcp-scopes';
import { routeMatches } from '../../sandbox/constants/sandbox-fence';

/**
 * Strada B, tappa 2 — the whole catalogue, not a slice.
 *
 * The claim this file exists to make checkable is a counting one: every tool
 * Flui publishes reaches the product through the API, as the caller, so the
 * guards on the routes are the authorization. The old shape of the bypass — a
 * `services` bag on the tool context — is gone from the type, so a tool that
 * wanted to go around the guards would no longer compile; what is still worth
 * pinning is that each tool actually goes somewhere, and that it goes to the
 * route whose gate is the one meant to decide.
 */

const UUID = '3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b';

/** Arguments that satisfy each tool's schema. Values are inert on purpose. */
const ARGS: Record<string, Record<string, unknown>> = {
  catalog_search: {},
  catalog_get_app: { slug: 'mariadb' },
  app_install: { slug: 'mariadb', displayName: 'MariaDB' },
  app_install_finish: { id: 'a-catalog' },
  catalog_udp_ports: { slug: 'jitsi', clusterId: 'c1' },
  app_uninstall: { id: 'a1' },
  spec_validate: { yaml: 'kind: Application' },
  access_revocation_preview: { grantId: 'g1' },
  access_grant_list: {},
  audit_event_list: {},
  access_grant_add: {
    principalType: 'user',
    principalRef: 'bob@acme.com',
    role: 'viewer',
    scopeType: 'global',
  },
  access_grant_remove: { grantId: 'g1' },
  access_request_list: {},
  access_request_create: {
    kind: 'application',
    id: 'a1',
    reason: 'The checkout fails with a database error.',
    durationMinutes: 60,
  },
  access_request_decide: { requestId: 'r1', decision: 'approve' },
  cluster_list: {},
  cluster_models_list: { clusterId: 'c1' },
  app_models_get: { id: 'a1' },
  app_models_set: { id: 'a1', models: ['my-provider/large'] },
  app_models_remove: { id: 'a1' },
  topology_get: {},
  cluster_resources: {},
  network_speed: {},
  cluster_orphaned_volumes: {},
  cluster_leftovers: {},
  control_restore_plan: {},
  control_restore_apps: { includeStopped: true },
  cluster_replicated_volumes_get: { id: 'c1' },
  cluster_replicated_volumes_enable: { id: 'c1', sizeGiB: 20 },
  cluster_ha_get: { id: 'c1' },
  cluster_disks_get: { id: 'c1' },
  cluster_ha_add_node: { id: 'c1', role: 'server', zone: 'hel1' },
  dns_wildcard_status: {},
  dns_wildcard_publish: {},
  dns_acme_resolvers: { clusterId: 'c1' },
  dns_acme_resolvers_pin: { clusterId: 'c1' },
  operation_status: { operationId: 'op1' },
  project_list: {},
  stack_list: { projectId: UUID },
  stack_get: { projectId: UUID, stackId: `install:${UUID}` },
  stack_suggest: { projectId: UUID, applicationId: UUID },
  stack_create: {
    projectId: UUID,
    name: 'Shop',
    components: [{ applicationId: UUID }],
  },
  stack_set_components: {
    projectId: UUID,
    stackId: UUID,
    components: [{ applicationId: UUID }],
  },
  stack_rename: { projectId: UUID, stackId: UUID, name: 'Web shop' },
  stack_dissolve: { projectId: UUID, stackId: UUID },
  stack_export: { projectId: UUID, stackId: UUID },
  stack_import: { projectId: UUID, clusterId: UUID, manifest: 'kind: Stack' },
  stack_instance_plan: { projectId: UUID, stackId: UUID },
  stack_instance_create: { projectId: UUID, stackId: UUID, originKey: 'pr-42' },
  stack_instance_list: { projectId: UUID, stackId: UUID },
  stack_instance_get: { projectId: UUID, instanceId: UUID },
  stack_instance_update: {
    projectId: UUID,
    instanceId: UUID,
    versions: [{ component: 'api', from: 'branch', ref: 'checkout' }],
  },
  stack_instance_extend: {
    projectId: UUID,
    instanceId: UUID,
    expiresAt: '2027-01-02T10:00:00Z',
  },
  stack_instance_retry: { projectId: UUID, instanceId: UUID },
  stack_instance_sleep: { projectId: UUID, instanceId: UUID },
  stack_instance_wake: { projectId: UUID, instanceId: UUID },
  stack_instance_open_addresses: { projectId: UUID, instanceId: UUID },
  stack_instance_recreate_data: { projectId: UUID, instanceId: UUID },
  stack_instance_plan_with_data: { projectId: UUID, stackId: UUID },
  stack_instance_create_with_data: {
    projectId: UUID,
    stackId: UUID,
    confirm: 'Shop',
  },
  stack_instance_plan_real_data: { projectId: UUID, instanceId: UUID },
  stack_instance_recreate_with_data: {
    projectId: UUID,
    instanceId: UUID,
    confirm: 'Shop',
    dataKeys: [{ component: 'api', name: 'SALT_KEY', use: 'reencrypt' }],
  },
  stack_instance_restore_data: { projectId: UUID, instanceId: UUID },
  stack_instance_removal_preview: { projectId: UUID, instanceId: UUID },
  stack_instance_delete: { projectId: UUID, instanceId: UUID },
  stack_instance_abandon: { projectId: UUID, instanceId: UUID },
  stack_instance_limits_get: {},
  stack_preview_get: { projectId: UUID, stackId: UUID },
  stack_preview_plan: { projectId: UUID, stackId: UUID, create: true },
  stack_preview_set: { projectId: UUID, stackId: UUID, create: true },
  stack_preview_request: { projectId: UUID, stackId: UUID, number: 42 },
  stack_preview_forks_plan: {
    projectId: UUID,
    stackId: UUID,
    clusterId: UUID,
  },
  stack_preview_forks_allow: {
    projectId: UUID,
    stackId: UUID,
    clusterId: UUID,
  },
  stack_preview_forks_stop: { projectId: UUID, stackId: UUID },
  stack_instance_limits_set: { perStack: 3 },
  stack_instance_defaults_set: { projectId: UUID, stackId: UUID, hours: 8 },
  stack_clone_plan: { projectId: UUID, stackId: UUID, name: 'shop-two' },
  stack_clone: { projectId: UUID, stackId: UUID, name: 'shop-two' },
  stack_clone_plan_with_data: {
    projectId: UUID,
    stackId: UUID,
    name: 'shop-two',
  },
  stack_clone_with_data: {
    projectId: UUID,
    stackId: UUID,
    name: 'shop-two',
    confirm: 'shop',
  },
  stack_clone_plan_real_data: { projectId: UUID, stackId: UUID },
  stack_clone_retry_with_data: {
    projectId: UUID,
    stackId: UUID,
    confirm: 'shop',
  },
  stack_clone_status: { projectId: UUID, stackId: UUID },
  stack_clone_retry: { projectId: UUID, stackId: UUID },
  stack_clone_abandon: { projectId: UUID, stackId: UUID },
  app_list: {},
  app_get: { id: 'a1' },
  app_status: { id: 'a1' },
  app_availability: { id: 'a1' },
  app_udp_ports: { id: 'a1' },
  app_build_reporting: { id: 'a1' },
  app_superseded_builds: {},
  app_build_reporting_repair: { id: 'a1' },
  db_import_get: { id: 'a1' },
  db_import_switch: { id: 'a1' },
  db_import_cancel: { id: 'a1' },
  app_egress: { id: 'a1' },
  app_debug: { id: 'a1' },
  app_releases: { id: 'a1' },
  app_events: { id: 'a1' },
  app_deploy_from_yaml: { yaml: 'kind: Application' },
  app_deploy_image: { image: 'nginx:1.25', name: 'my-app' },
  app_manifest_validate: { yaml: 'kind: Application' },
  app_deploy: { id: 'a1' },
  app_scale: { id: 'a1', replicas: 2 },
  app_restart: { id: 'a1' },
  app_stop: { id: 'a1' },
  app_start: { id: 'a1' },
  app_delete: { id: 'a1' },
  app_removal_preview: { id: 'a1' },
  app_traffic: { id: 'a1' },
  app_alerts: { id: 'a1' },
  alert_destination_list: {},
  alert_destination_add: {
    kind: 'webhook',
    target: 'https://hooks.example.com/flui',
    min_severity: 'warning',
    scope: 'infrastructure',
  },
  alert_destination_remove: { id: 'd1' },
  alert_destination_test: { id: 'd1' },
  log_sources: {},
  app_logs: {},
  template_list: {},
  template_get: { framework: 'nextjs' },
  repo_list: {},
  integration_status: {},
  github_setup: {},
  github_connect: {},
  repo_connect: { repository: 'acme/api' },
  // The id form, so the stand-in does not have to hold a repository list
  // for the lookup to find. That both forms are accepted is pinned in
  // `repo.tools.spec.ts`, where the list can be described.
  repo_map: { repository: '11111111-1111-1111-1111-111111111111' },
  repo_map_apply: { repository: '11111111-1111-1111-1111-111111111111' },
  backup_status: {},
  backup_platform_readiness: {},
  backup_platform_rebuild: {},
  backup_coverage: {},
  backup_policy_list: {},
  backup_heartbeat: {},
  backup_policy_activity: { policyId: 'p1', limit: 5 },
  backup_run: { policyId: 'p1' },
  backup_policy_pause: { policyId: 'p1' },
  backup_policy_resume: { policyId: 'p1' },
  backup_destination_set_cost: {
    destinationId: 'd1',
    costPerGbMonthCents: 1.606,
  },
  backup_list: { clusterId: 'c1' },
  backup_restore_database: { artifactId: 'art1', name: 'pg-back' },
  app_volume_backup_list: { applicationId: 'a1' },
  backup_cluster_protection: { clusterId: 'c1' },
  backup_velero_footprint: { clusterId: 'c1' },
  backup_velero_uninstall: { clusterId: 'c1' },
  app_backup_before_deploy: { applicationId: 'a1', enabled: true },
  app_backup_skip: { applicationId: 'a1', note: 'scratch copy' },
  app_volume_backup_browse: {
    applicationId: 'a1',
    backupId: 'b1',
    path: 'uploads',
  },
  migrate_app: { srcAppId: 'a1', targetClusterId: 'c2' },
  migrate_db: { srcAppId: 'a1', targetClusterId: 'c2' },
  migrate_full: { appId: 'a1', dbAppId: 'd1', targetClusterId: 'c2' },
  migration_list: {},
  migration_get: { type: 'app', id: 'm1' },
  migration_cutover: { type: 'app', id: 'm1' },
  migration_abort: { type: 'app', id: 'm1' },
  migration_destroy_source: { type: 'app', id: 'm1' },
  schedule_list: { id: 'a1' },
  schedule_create: {
    id: 'a1',
    name: 'nightly',
    schedule: '0 2 * * *',
    command: 'echo hi',
  },
  schedule_trigger: { id: 'a1', name: 'nightly' },
  schedule_update: { id: 'a1', name: 'nightly', schedule: '0 3 * * *' },
  schedule_suspend: { id: 'a1', name: 'nightly' },
  schedule_resume: { id: 'a1', name: 'nightly' },
  schedule_runs: { id: 'a1', name: 'nightly' },
  schedule_delete: { id: 'a1', name: 'nightly' },
  gateway_list_routes: { id: 'a1' },
  gateway_route_add: { id: 'a1', host: 'api.example.com' },
  app_messaging_get: { id: 'a1' },
  app_messaging_connect: { id: 'a1' },
  app_messaging_disconnect: { id: 'a1' },
  app_messaging_scale: { id: 'a1', stream: 'S', consumer: 'C' },
  app_queue_list: { id: 'a1' },
  app_queue_create: {
    id: 'a1',
    name: 'ORDERS',
    maxAgeHours: 24,
    maxDeliver: 5,
    deadLetter: true,
  },
  app_queue_delete: { id: 'a1', name: 'ORDERS' },
  identity_installs_list: {},
  identity_users_list: { installId: 'i1' },
  identity_user_invite: {
    installId: 'i1',
    email: 'alice@example.com',
    givenName: 'Alice',
    familyName: 'Doe',
  },
  identity_user_block: { installId: 'i1', userId: 'u1', blocked: true },
  identity_user_invite_resend: { installId: 'i1', userId: 'u1' },
  app_identity_get: { id: 'a1' },
  app_identity_connect: {
    id: 'a1',
    identityInstallId: 'i1',
    redirectPaths: ['/auth/callback'],
  },
  app_identity_disconnect: { id: 'a1' },
  gateway_set_policy: { id: 'a1', endpointId: 'e1' },
  gateway_status: { id: 'a1' },
  gateway_route_compiled: { id: 'a1', endpointId: 'e1' },
  gateway_route_remove: { id: 'a1', endpointId: 'e1' },
  gateway_route_sync: { id: 'a1', endpointId: 'e1' },
  db_sessions: { id: 'a1', all: true },
  db_session_cancel: {
    id: 'a1',
    pid: 42,
    backendStart: '2026-10-12T07:00:00.123Z',
  },
  db_pooler_get: { id: 'a1' },
  db_ha_get: { id: 'a1' },
  db_ha_enable: { id: 'a1', durability: 'required' },
  db_pooler_client_close: {
    id: 'a1',
    clientId: 5,
    pod: 'pg-pooler-1',
    connectTime: '2026-10-12 07:00:00 UTC',
  },
  db_session_terminate: {
    id: 'a1',
    pid: 42,
    backendStart: '2026-10-12T07:00:00.123Z',
  },
  mail_readiness: {},
  mail_events: {},
  mail_identity: {},
  identity_console_status: {},
  mail_suppressions: {},
  app_variable_request: { applicationId: 'a1', key: 'STRIPE_SECRET_KEY' },
  // The delivery hand-offs. Not one of them accepts a value, so there is
  // nothing here that could stand in for a credential — which is itself the
  // thing worth noticing about this block.
  api_key_request: { purpose: 'read the deploy status nightly' },
  ghcr_token_request: {},
  mail_provider_request: { provider: 'brevo' },
  backup_destination_request: { name: 'nightly', bucket: 'flui-backups' },
  registry_storage_request: { kind: 'scaleway', region: 'fr-par' },
  registry_traffic: { window: '7d' },
  traffic_watch: {},
  installation_now: {},
  app_health_checks: { id: 'a1b2c3d4-0000-4000-8000-000000000001' },
  app_capacity_advice: { id: 'a1b2c3d4-0000-4000-8000-000000000001' },
  provider_credentials_request: { provider: 'hetzner' },
  inference_connection_request: {},
  user_invite_request: { email: 'bob@acme.com' },
  sign_in_provider_request: { provider: 'github' },
  operating_context_read: {},
  get_started: {},
  my_permissions: {},
  request_get: { requestId: '5b0f3f8e-6f3c-4e0e-9f61-0d9d2a4f0c11' },
  request_list: {},
  inbox_list: {},
  operator_list: {},
  operator_runs: {},
  workspace_list: {},
  workspace_jobs: { workspace_id: '5b0f3f8e-6f3c-4e0e-9f61-0d9d2a4f0c11' },
  credential_scope_request: { scopes: ['mcp:not:yet'], reason: 'test' },
  // An explicit revision on purpose: without one the tool reads the revision
  // history first, and the stand-in API answers every unlisted path with one
  // object rather than a list. Choosing the target from that history is pinned
  // in `self-service.tools.spec.ts`, where the history can be described.
  app_rollback: { id: 'a1', revisionNumber: 2 },
  app_promotion_preview: { id: 'a1', sourceId: 'a2' },
  app_promote: {
    id: 'a1',
    sourceId: 'a2',
    revisionNumber: 2,
    digest: `sha256:${'a'.repeat(64)}`,
  },
  app_set_resources: { id: 'a1', limits: { memory: '512Mi' } },
  app_crash_apply: { id: 'a1', diagnosisId: 'd1' },
  app_resource_proposal: { id: 'a1' },
  app_resource_proposal_apply: { id: 'a1' },
  app_resource_proposal_defer: { id: 'a1' },
  app_maintenance: { id: 'a1' },
  app_maintenance_set: { id: 'a1', mode: 'follow' },
  maintenance_notices: {},
  app_deferred_cancel: { id: 'a1', actionId: 'd1' },
  cluster_maintenance: { clusterId: 'c1' },
  cluster_egress: { clusterId: 'c1' },
  cluster_maintenance_set: {
    clusterId: 'c1',
    timezone: 'UTC',
    slots: [{ days: ['tue'], start: '02:00', durationMinutes: 120 }],
  },
  cluster_maintenance_clear: { clusterId: 'c1' },
  app_reconcile: { id: 'a1' },
  app_metrics: { id: 'a1' },
  app_variables: { applicationId: 'a1' },
  app_variable_set: { applicationId: 'a1', variables: { LOG_LEVEL: 'debug' } },
  cluster_capacity_plan: {},
  cost_overview: {},
  cluster_node_list: {},
  server_type_list: { provider: 'hetzner' },
  node_install_log: { operationId: 'op1', since: 120 },
  cluster_node_scale_preview: { nodeId: 'n1' },
  cluster_storage_status: {},
  platform_component_list: {},
  cluster_inventory: {},
  cluster_node_maintenance: {},
  installation_status_report: {},
  security_overview: {},
  cluster_vulnerabilities: {},
  cluster_security_updates_set: { enabled: false },
  cluster_server_isolation_set: { enabled: true },
  cluster_name_servers: {},
  cluster_name_servers_set: { source: 'addresses', servers: ['9.9.9.10'] },
  cluster_ssh_access: {},
  own_server_uninstall_command: {},
  cluster_ssh_key_add: {
    publicKey:
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIC9aIpxssrUm25bmCv1xBXTX9smZLjqcOVpB0tm9bOqY person@laptop',
  },
  cluster_ssh_password_login_set: { allowed: false },
  dns_issuer_list: {},
  dns_internal_hosting: {},
  san_certificate_list: {},
  cluster_create: {
    name: 'prod',
    provider: 'hetzner',
    region: 'fsn1',
    nodeSize: 'cx22',
    workerCount: 1,
  },
  cluster_node_remove: { nodeId: 'n1' },
  cluster_node_resize: { nodeId: 'n1', targetServerType: 'cx32' },
  cluster_node_uncordon: { nodeId: 'n1' },
  cluster_storage_expand: { targetSizeGb: 100 },
  cluster_power: { action: 'stop' },
  cluster_autoscale_set: { autoscalingEnabled: true },
  cluster_firewall_enable: {},
  cluster_host_firewall_set: { enabled: true },
  platform_component_redeploy: { componentKey: 'traefik' },
  dns_issuer_configure: { type: 'http', acmeEmail: 'ops@example.com' },
  san_certificate_create: {
    name: 'multi',
    fqdns: ['a.example.com'],
    certChallenge: 'http-01',
  },
  mail_domain_publish: { domain: 'example.com' },
  scaling_group_get: { groupId: 'g1' },
  scaling_group_retry_purchase: { groupId: 'g1' },
  app_autoscale: { id: 'a1', enabled: true, min: 1, max: 3 },
  app_auto_deploy: { id: 'a1', enabled: false },
  cluster_provider_check: { provider: 'scaleway' },
  management_network_status: {},
  management_network_set: { enabled: true },
  cluster_node_recover_access: { nodeId: 'n1', sourceIp: '203.0.113.7' },
  scaling_approve_purchase: { groupId: 'g1', shape: 'cpx22', region: 'fsn1' },
  scaling_approve_removal: { groupId: 'g1', node: 'prod-eu-worker-2' },
  scaling_group_floor: { groupId: 'g1', min: 2 },
  scaling_preview: { groupId: 'g1' },
  scaling_cost: { min: 1, max: 3 },
  scaling_overview: {},
  scaling_why: { groupId: 'g1' },
  scaling_group_set: { groupId: 'g1', bounds: { min: 1, desired: 2, max: 3 } },
  problem_list: { id: 'a1' },
  log_overview: {},
  log_search: { search: 'timeout' },
  server_sign_ins: { serverId: 'n1' },
  platform_update_status: {},
  platform_update_plan: { targetVersion: '0.20.0' },
  platform_update_apply: { targetVersion: '0.20.0', planId: 'p1' },
  platform_install_values_plan: { clusterId: 'c1' },
};

/**
 * A scaling group with its bounds, limits and capability in place.
 *
 * The generic reply below has none of those, and the projections do arithmetic
 * on all three — the sentence they hand a person is derived from them, so an
 * object without them is not a thinner answer, it is a different tool.
 */
const SCALING_GROUP = {
  id: 'g1',
  name: 'general',
  clusterId: 'c1',
  clusterName: 'one',
  provider: 'hetzner',
  capability: {
    provider: 'hetzner',
    canProvision: true,
    hasCatalogue: true,
    billing: 'hourly',
  },
  bounds: { min: 1, desired: 2, max: 5 },
  regions: ['fsn1'],
  shapes: ['cx22'],
  strategy: 'cheapest',
  settleSeconds: 30,
  limits: { hourlyBillingOnly: false, maxMonthlyCost: 40 },
  provision: 'automatic',
  acts: {
    acts: true,
    says: 'This installation may commit up to €200 a month on its own, and only through groups set to buy automatically.',
    monthlyEur: 200,
  },
  standingOrders: [],
  requirement: null,
};

interface Recorded {
  method: string;
  path: string;
}

/** Whatever each path has to answer for the tool bodies to run to the end. */
const ARRAY_PATHS = [
  /^\/templates$/,
  /^\/repositories$/,
  /^\/mail\/(events|suppressions)$/,
  /^\/backup-policies$/,
  /^\/backup-destinations$/,
  /^\/mail\/connections$/,
  /^\/inference\/connections$/,
  /^\/management\/providers$/,
  /^\/auth\/users(\?|$)/,
  /^\/auth\/api-keys$/,
  /^\/clusters\/[^/]+\/applications$/,
  /^\/applications\/[^/]+\/(schedules|resources)$/,
  /^\/applications\/[^/]+\/schedules\/[^/]+\/runs$/,
  /^\/applications\/[^/]+\/gateway\/routes$/,
  /^\/applications\/[^/]+\/debug\/pods$/,
];

function replyFor(path: string): unknown {
  if (path.startsWith('/topology')) {
    return {
      version: '2',
      generatedAt: '2026-10-22T10:00:00.000Z',
      clusters: [],
      servers: [],
      stacks: [],
      apps: [],
      links: [],
      clusterLinks: [],
      projects: [],
    };
  }
  if (path === '/infrastructure/clusters') return [{ id: 'c1', name: 'one' }];
  if (path.startsWith('/infrastructure/scaling-groups/')) {
    return path.endsWith('/decisions') ? [] : SCALING_GROUP;
  }
  if (path.startsWith('/infrastructure/scaling')) return [];
  if (/\/scaling-groups$/.test(path)) return [SCALING_GROUP];
  if (ARRAY_PATHS.some((re) => re.test(path))) return [];
  if (path === '/infrastructure/leftovers') return { clusters: [] };
  if (path === '/infrastructure/network-speed')
    return { places: [], links: [], left: [] };
  if (path === '/infrastructure/network-speed/history') return [];
  if (path.endsWith('/storage/orphaned-claims')) {
    return {
      clusterId: 'c1',
      namespacesScanned: ['user-a1b2c3'],
      claims: [],
      totalBytes: 0,
      totalLabel: '0 B',
    };
  }
  if (path.endsWith('/resource-availability')) {
    return {
      canDeploy: true,
      reason: null,
      autoscalingEnabled: false,
      used: { cpu: '100m', memory: '512Mi' },
      total: { cpu: '2', memory: '4Gi' },
      available: { cpu: '1900m', memory: '3.5Gi' },
    };
  }
  if (path === '/catalog') return [{ slug: 'mariadb', name: 'MariaDB' }];
  // The cluster controller answers its async routes in snake case, which is the
  // shape the infrastructure-operation tools normalise before reporting a handle.
  if (
    /(workers|\/stop|\/start)$/.test(path) ||
    path === '/infrastructure/clusters'
  ) {
    return { operation_id: 'op1', status: 'pending' };
  }
  if (path === '/operating-context/advice') {
    return { preamble: 'p', advice: [], needsReview: [], conflicts: [] };
  }
  if (path.endsWith('/dns-zone/list')) return [{ id: 'z1', dnsZone: {} }];
  if (path.endsWith('/releases')) return { releases: [] };
  if (path.endsWith('/alerts')) return { alerts: [], firing: 0 };
  if (path.endsWith('/operations')) return { items: [{ id: 'op1' }] };
  if (path === '/repositories/import') {
    return { repositories: [{ id: 'r1', fullName: 'acme/api', status: 'ok' }] };
  }
  if (path.startsWith('/repositories/github-app/install-url')) {
    return { alreadyConnected: false, installUrl: 'https://github.test/i' };
  }
  if (path.startsWith('/variables/')) {
    return { data: {}, sensitiveKeys: [], pendingKeys: ['STRIPE_SECRET_KEY'] };
  }
  if (path.endsWith('/resources/proposal')) {
    return { proposal: { consequence: { limits: { memory: '512Mi' } } } };
  }
  if (path.endsWith('/crash-diagnoses/d1')) {
    return {
      suggestedAction: { payload: { limits: { memory: '512Mi' } } },
    };
  }
  if (path === '/applications/a-catalog') {
    return { id: 'a-catalog', name: 'Wiki', catalogInstallId: 'i1' };
  }
  if (path === '/applications/a1') return { id: 'a1', slug: 'my-api' };
  if (path.endsWith('/install') && path.startsWith('/catalog/')) {
    return { id: 'i1', displayName: 'MariaDB', status: 'PENDING' };
  }
  if (path.endsWith('/install')) {
    return {
      removed: 'application',
      operationId: 'op1',
      status: 'PENDING',
      done: false,
    };
  }
  if (path.endsWith('-migrations')) return [];
  return {
    id: 'x1',
    status: 'PENDING',
    infrastructureOperationId: 'op1',
    manifestJson: {},
    githubUrl: 'https://github.test/manifest',
    state: 's1',
  };
}

function ctxFor(calls: Recorded[]): McpToolContext {
  const send = (method: string, path: string) => {
    calls.push({ method, path });
    return Promise.resolve(replyFor(path)) as Promise<never>;
  };
  const api: McpApiCaller = {
    get: (path) => send('GET', path),
    post: (path) => send('POST', path),
    put: (path) => send('PUT', path),
    patch: (path) => send('PATCH', path),
    delete: (path) => send('DELETE', path),
  };
  return {
    user: { userId: 'u1', email: 'agent@flui.cloud' },
    scopes: new Set<string>(Object.values(MCP_SCOPE)),
    allowDestructive: true,
    surface: 'mcp',
    actor: { kind: 'agent', keyId: 'k1' },
    audit: { record: jest.fn().mockResolvedValue(undefined) },
    api,
  } as unknown as McpToolContext;
}

const find = (name: string): ToolDef => {
  const tool = ALL_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`tool ${name} not found`);
  return tool;
};

async function pathsOf(name: string): Promise<Recorded[]> {
  const calls: Recorded[] = [];
  const result = await runTool(ctxFor(calls), find(name), ARGS[name]);
  const body = (result as { content?: Array<{ text: string }> }).content?.[0]
    ?.text;
  if ((result as { isError?: boolean }).isError) {
    throw new Error(`${name} came back as an error: ${body}`);
  }
  return calls;
}

describe('strada B — the whole tool catalogue goes over the wire', () => {
  it('has an argument set for every published tool, and no stragglers', () => {
    const byName = (a: string, b: string) => a.localeCompare(b);
    expect(ALL_TOOLS.map((t) => t.name).sort(byName)).toEqual(
      Object.keys(ARGS).sort(byName),
    );
  });

  it.each(ALL_TOOLS.map((t) => t.name))(
    '%s reaches the product only by calling the API',
    async (name) => {
      const calls = await pathsOf(name);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(call.path.startsWith('/')).toBe(true);
    },
  );

  it('offers the tool context no way to reach a service at all', () => {
    const ctx = ctxFor([]) as unknown as Record<string, unknown>;
    // The bypass is not merely unused: `McpServices` is off the type, so there
    // is nothing on the context a future tool could reach for by accident.
    expect(ctx.services).toBeUndefined();
    expect(Object.keys(ctx)).not.toContain('services');
  });

  /**
   * One row per tool whose gate is the reason the conversion was done at all.
   * If a route ever moves, this is what says so out loud instead of quietly
   * sending an agent somewhere with a different gate on it.
   */
  it.each([
    ['app_get', 'GET /applications/a1'],
    ['topology_get', 'GET /topology?stacks=true'],
    ['app_status', 'GET /applications/a1/runtime'],
    ['app_availability', 'GET /applications/a1/availability'],
    ['app_egress', 'GET /applications/a1/egress'],
    ['app_restart', 'POST /applications/a1/restart'],
    ['app_scale', 'PATCH /applications/a1/replicas'],
    ['app_stop', 'POST /applications/a1/stop'],
    ['app_start', 'POST /applications/a1/start'],
    ['app_events', 'GET /applications/a1/events'],
    ['app_releases', 'GET /applications/a1/releases'],
    ['app_debug', 'GET /applications/a1/debug/pods'],
    ['app_deploy', 'POST /applications/a1/deploy'],
    ['app_deploy_from_yaml', 'POST /applications/deploy-from-yaml'],
    ['app_deploy_image', 'POST /clusters/c1/applications'],
    ['app_manifest_validate', 'POST /applications/manifest/validate'],
    ['app_delete', 'DELETE /applications/a1/install?services='],
    ['app_removal_preview', 'GET /applications/a1/removal-preview'],
    ['credential_scope_request', 'PATCH /auth/api-keys/k1/scopes'],
    ['app_uninstall', 'DELETE /applications/a1/install?services='],
    ['app_traffic', 'GET /observability/applications/a1/traffic'],
    ['app_alerts', 'GET /observability/applications/a1/alerts'],
    ['alert_destination_list', 'GET /observability/alert-destinations'],
    ['alert_destination_add', 'POST /observability/alert-destinations'],
    ['alert_destination_remove', 'DELETE /observability/alert-destinations/d1'],
    [
      'alert_destination_test',
      'POST /observability/alert-destinations/d1/test',
    ],
    ['schedule_list', 'GET /applications/a1/schedules'],
    ['schedule_delete', 'DELETE /applications/a1/schedules/nightly'],
    ['gateway_route_add', 'POST /applications/a1/gateway/routes'],
    ['app_messaging_get', 'GET /applications/a1/messaging'],
    ['app_messaging_connect', 'PUT /applications/a1/messaging'],
    ['app_messaging_disconnect', 'DELETE /applications/a1/messaging'],
    ['app_messaging_scale', 'PUT /applications/a1/messaging/scaling'],
    ['app_queue_list', 'GET /applications/a1/messaging/queues'],
    ['app_queue_create', 'POST /applications/a1/messaging/queues'],
    ['app_queue_delete', 'DELETE /applications/a1/messaging/queues/ORDERS'],
    ['identity_installs_list', 'GET /identity/installs'],
    ['identity_users_list', 'GET /identity/installs/i1/users'],
    ['identity_user_invite', 'POST /identity/installs/i1/users'],
    ['identity_user_block', 'POST /identity/installs/i1/users/u1/block'],
    [
      'identity_user_invite_resend',
      'POST /identity/installs/i1/users/u1/resend-invite',
    ],
    ['app_identity_get', 'GET /applications/a1/identity'],
    ['app_identity_connect', 'PUT /applications/a1/identity'],
    ['app_identity_disconnect', 'DELETE /applications/a1/identity'],
    ['gateway_status', 'GET /applications/a1/gateway/status'],
    ['gateway_route_remove', 'DELETE /applications/a1/gateway/routes/e1'],
    ['gateway_route_sync', 'POST /applications/a1/gateway/routes/e1/reconcile'],
    ['db_sessions', 'GET /applications/a1/db/sessions?all=true'],
    ['db_session_cancel', 'POST /applications/a1/db/sessions/42/cancel'],
    ['db_session_terminate', 'POST /applications/a1/db/sessions/42/terminate'],
    ['db_pooler_get', 'GET /applications/a1/db/pooler'],
    ['db_ha_get', 'GET /applications/a1/db/high-availability'],
    ['db_ha_enable', 'POST /applications/a1/db/high-availability'],
    [
      'db_pooler_client_close',
      'POST /applications/a1/db/pooler/clients/5/close',
    ],
    ['spec_validate', 'POST /catalog/validate'],
    ['app_install', 'POST /catalog/mariadb/install'],
    ['backup_policy_activity', 'GET /backup-policies/p1/activity'],
    ['backup_run', 'POST /backup-jobs'],
    ['backup_policy_pause', 'POST /backup-policies/p1/pause'],
    ['app_volume_backup_list', 'GET /applications/a1/volume-backups'],
    ['backup_cluster_protection', 'GET /clusters/c1/backups/protection'],
    ['backup_velero_footprint', 'GET /clusters/c1/backups/velero'],
    ['backup_velero_uninstall', 'POST /clusters/c1/backups/velero/uninstall'],
    ['app_backup_before_deploy', 'PUT /applications/a1/backup-before-deploy'],
    ['app_backup_skip', 'PUT /applications/a1/backup-decision'],
    [
      'app_volume_backup_browse',
      'GET /applications/a1/volume-backups/b1/files',
    ],
    ['migrate_app', 'POST /app-migrations'],
    ['migration_cutover', 'POST /app-migrations/m1/cutover'],
    ['migration_abort', 'DELETE /app-migrations/m1'],
    ['repo_list', 'GET /repositories'],
    ['repo_connect', 'POST /repositories/import'],
    // The two query parameters the route reads live in the path, because
    // `McpApiCaller.post` has no query argument. The fence and this suite
    // both compare on the path before the `?`.
    [
      'repo_map',
      'POST /repositories/11111111-1111-1111-1111-111111111111/map?clusterId=c1',
    ],
    [
      'repo_map_apply',
      'POST /repositories/11111111-1111-1111-1111-111111111111/map/apply',
    ],
    [
      'github_setup',
      'POST /repositories/github/setup/github-app/manifest-start',
    ],
    ['github_connect', 'GET /repositories/github-app/install-url'],
    ['mail_readiness', 'GET /mail/readiness'],
    ['log_sources', 'GET /observability/clusters/c1/apps/log-sources'],
    ['app_logs', 'GET /observability/clusters/c1/apps/logs'],
    ['app_list', 'GET /clusters/c1/applications'],
    ['project_list', 'GET /projects'],
    ['stack_list', `GET /projects/${UUID}/stacks`],
    ['stack_create', `POST /projects/${UUID}/stacks`],
    ['stack_dissolve', `DELETE /projects/${UUID}/stacks/${UUID}`],
    ['stack_export', `GET /projects/${UUID}/stacks/${UUID}/export`],
    ['stack_import', `POST /projects/${UUID}/stacks/import`],
    [
      'stack_instance_create',
      `POST /projects/${UUID}/stacks/${UUID}/instances`,
    ],
    [
      'stack_instance_update',
      `PATCH /projects/${UUID}/stack-instances/${UUID}`,
    ],
    [
      'stack_instance_delete',
      `DELETE /projects/${UUID}/stack-instances/${UUID}`,
    ],
    ['stack_preview_set', `PUT /projects/${UUID}/stacks/${UUID}/previews`],
    [
      'stack_instance_defaults_set',
      `PUT /projects/${UUID}/stacks/${UUID}/instance-defaults`,
    ],
    [
      'stack_preview_request',
      `POST /projects/${UUID}/stacks/${UUID}/previews/pull-requests`,
    ],
    [
      'stack_preview_forks_allow',
      `PUT /projects/${UUID}/stacks/${UUID}/previews/forks`,
    ],
    [
      'stack_preview_forks_stop',
      `DELETE /projects/${UUID}/stacks/${UUID}/previews/forks`,
    ],
    ['stack_clone', `POST /projects/${UUID}/stacks/${UUID}/clone`],
    ['stack_clone_abandon', `DELETE /projects/${UUID}/stacks/${UUID}/cloning`],
    ['operation_status', 'GET /infrastructure/operations/op1'],
    ['node_install_log', 'GET /infrastructure/operations/op1/log/chunk'],
    [
      'cluster_orphaned_volumes',
      'GET /infrastructure/clusters/c1/storage/orphaned-claims',
    ],
    ['cluster_leftovers', 'GET /infrastructure/leftovers'],
    ['network_speed', 'GET /infrastructure/network-speed/history'],
    [
      'control_restore_plan',
      'GET /infrastructure/clusters/control-restore/plan',
    ],
    ['control_restore_apps', 'POST /infrastructure/clusters/control-restore'],
    [
      'cluster_replicated_volumes_get',
      'GET /infrastructure/clusters/c1/replicated-volumes',
    ],
    [
      'cluster_replicated_volumes_enable',
      'POST /infrastructure/clusters/c1/replicated-volumes',
    ],
    ['cluster_ha_get', 'GET /infrastructure/clusters/c1/high-availability'],
    ['cluster_disks_get', 'GET /infrastructure/clusters/c1/storage/disks'],
    [
      'cluster_ha_add_node',
      'POST /infrastructure/clusters/c1/high-availability/nodes',
    ],
    ['access_revocation_preview', 'GET /iam/grants/g1/revocation-preview'],
    ['access_grant_list', 'GET /iam/grants'],
    ['access_grant_add', 'POST /iam/grants'],
    ['access_grant_remove', 'DELETE /iam/grants/g1'],
    ['access_request_list', 'GET /iam/access-requests'],
    ['access_request_create', 'POST /iam/access-requests'],
    ['access_request_decide', 'POST /iam/access-requests/r1/approve'],
    ['audit_event_list', 'GET /audit/events'],
    ['operating_context_read', 'GET /operating-context/advice'],
    ['get_started', 'GET /auth/agent-skill'],
    [
      'request_get',
      'GET /agent/proposals/5b0f3f8e-6f3c-4e0e-9f61-0d9d2a4f0c11',
    ],
    ['request_list', 'GET /agent/proposals'],
    // The machine room. Every write here lands on a route carrying
    // `@ActionCycle`, which is where the pause is — never in the tool.
    ['cluster_capacity_plan', 'GET /infrastructure/clusters/c1/capacity-plan'],
    ['cost_overview', 'GET /infrastructure/costs'],
    ['cluster_create', 'POST /infrastructure/clusters'],
    ['cluster_node_remove', 'DELETE /infrastructure/clusters/c1/workers/n1'],
    ['cluster_power', 'POST /infrastructure/clusters/c1/stop'],
    [
      'cluster_storage_expand',
      'POST /infrastructure/clusters/c1/storage/expand',
    ],
    ['cluster_autoscale_set', 'PATCH /infrastructure/clusters/c1/autoscale'],
    ['cluster_firewall_enable', 'POST /firewalls/cluster/c1/enable'],
    ['cluster_host_firewall_set', 'POST /firewalls/cluster/c1/host-layer'],
    [
      'platform_component_redeploy',
      'POST /infrastructure/clusters/c1/platform-components/traefik/actions/redeploy',
    ],
    [
      'dns_issuer_configure',
      'POST /clusters/c1/dns-zone/configure-issuer/http',
    ],
    ['san_certificate_create', 'POST /clusters/c1/san-certificates'],
    ['mail_domain_publish', 'POST /mail/domains/example.com/publish'],
    ['platform_update_status', 'GET /platform/updates/current'],
    ['platform_update_plan', 'POST /platform/updates/plan'],
    ['platform_update_apply', 'POST /platform/updates'],
    [
      'platform_install_values_plan',
      'POST /platform/updates/manifests/values/plan',
    ],
  ])('%s lands on %s', async (name, expected) => {
    const calls = await pathsOf(name);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toContain(expected);
  });

  /**
   * The route decision 33 made the operator's own: an application's operations,
   * behind AppAccessGuard, instead of the infrastructure one behind a section
   * they do not hold.
   */
  it('reads an application operation through the application, when told which', async () => {
    const calls: Recorded[] = [];
    await runTool(ctxFor(calls), find('operation_status'), {
      operationId: 'op1',
      applicationId: 'a1',
    });
    expect(calls.map((c) => c.path)).toEqual(['/applications/a1/operations']);
  });

  it('escapes every identifier it receives instead of pasting it into a path', async () => {
    const calls: Recorded[] = [];
    await runTool(ctxFor(calls), find('schedule_runs'), {
      id: '../../secrets',
      name: 'a/b',
    });
    expect(calls[0].path).toBe(
      '/applications/..%2F..%2Fsecrets/schedules/a%2Fb/runs',
    );
  });

  /**
   * `routes` is a declaration of where a tool goes, and a declaration is only
   * worth anything while it is true. The visibility filter for a guest reads it
   * and asks the fence about it, so a tool that quietly moved to another route
   * would be offered — or hidden — on the strength of a sentence about a route
   * it no longer calls.
   *
   * The last call is the one checked because it is the one the tool is *about*:
   * everything before it is preparation — resolving the sole cluster, reading
   * an application before writing to it — and gates nothing the tool exists to
   * do.
   */
  describe('every tool says where it goes, and goes there', () => {
    it('declares at least one route for each tool', () => {
      const undeclared = ALL_TOOLS.filter((t) => !t.routes?.length).map(
        (t) => t.name,
      );
      expect(undeclared).toEqual([]);
    });

    it.each(ALL_TOOLS.map((t) => t.name))(
      '%s ends on a route it declared',
      async (name) => {
        const calls = await pathsOf(name);
        const last = calls[calls.length - 1];
        const declared = find(name).routes ?? [];
        const matched = declared.some((route) => {
          const [verb, pattern] = route.split(' ');
          return (
            verb === last.method &&
            routeMatches(pattern, last.path.split('?')[0])
          );
        });
        expect(
          matched ? true : `${last.method} ${last.path} not in ${declared}`,
        ).toBe(true);
      },
    );
  });

  /** Decision 40: the tool no longer carries a copy of the route's rule. */
  it('leaves github_setup with no gate of its own', async () => {
    const source = (
      find('github_setup').run as { toString(): string }
    ).toString();
    expect(source).not.toContain('isAdmin');
  });
});
