/**
 * What a visitor without an account is served: the example world, and nothing
 * else of this installation.
 *
 * A signed-in guest shares many of these routes and gets their own applications
 * from them, so these rules are kept out of `SANDBOX_STAND_INS` and apply to a
 * visitor only. A read that is neither here nor in {@link VISITOR_READS_FOR_REAL}
 * is refused: a route added to the fence for a guest never opens to a visitor by
 * itself.
 */
import type {
  SandboxStandInParams,
  SandboxStandInRule,
} from './sandbox-stand-in';
import { findSandboxStandIn, SANDBOX_STAND_INS } from './sandbox-stand-in';
import { HttpVerb, routeMatches } from '../constants/sandbox-fence';
import { CLUSTER_ID } from './sandbox-world-core';
import {
  exampleApplication,
  exampleAppVariables,
  exampleAvailability,
  exampleBackupProtection,
  exampleRelease,
  exampleApplications,
  exampleApplicationsGrouped,
  exampleEndpoints,
  exampleProjects,
  exampleRevision,
  exampleRevisions,
} from './sandbox-world-apps';
import {
  exampleApplicationEvents,
  exampleRuntime,
  exampleCrashDiagnoses,
  exampleCrashDiagnosis,
  exampleProblems,
} from './sandbox-world-app-events';
import {
  exampleApplicationLogs,
  exampleApplicationLogVolume,
} from './sandbox-world-logs';
import {
  exampleLogEvents,
  exampleLogOverview,
  exampleLogs,
} from './sandbox-world-journal';
import {
  exampleAcmeResolvers,
  exampleNameServers,
  exampleAdvice,
  exampleClusterProtection,
  exampleFluiNetwork,
  examplePlatformBackup,
  exampleRebuild,
  exampleWildcard,
  exampleAutoscaleDefaults,
  exampleMaintenanceWindow,
  exampleAutoscaleStatus,
  exampleCertificateIssuers,
  exampleCluster,
  exampleClusterCapabilities,
  exampleClusterDnsZones,
  exampleClusters,
  exampleEgressPolicy,
  exampleResourceAvailability,
  exampleSystemDns,
} from './sandbox-world-overview';
import {
  exampleApplicationAlerts,
  exampleApplicationMetrics,
  exampleCapacityAdvice,
  exampleHealthChecks,
  exampleApplicationMetricsHistory,
  exampleApplicationsMetrics,
  exampleApplicationsMetricsHistory,
  exampleClusterHealth,
  exampleClusterMetrics,
  exampleClusterMetricsHistory,
  exampleFleetMetrics,
} from './sandbox-world-telemetry';
import {
  exampleApplicationTraffic,
  exampleApplicationTrafficHistory,
  exampleClusterTraffic,
} from './sandbox-world-traffic';
import { exampleClusterNodes } from './sandbox-world-scaling-fleet';

const nothing = () => [];

const read = (
  pattern: string,
  build: SandboxStandInRule['build'],
): SandboxStandInRule => ({ verbs: ['GET'], pattern, build });

const CLUSTER = '/infrastructure/clusters/:id';
const OBSERVED = '/observability/clusters/:clusterId';
const OBSERVED_APP = '/observability/applications/:id';

export const SHOWCASE_STAND_INS: SandboxStandInRule[] = [
  read('/infrastructure/clusters', exampleClusters),
  read(CLUSTER, exampleCluster),
  read(`${CLUSTER}/nodes`, exampleClusterNodes),
  read(`${CLUSTER}/egress-policy`, exampleEgressPolicy),
  read(`${CLUSTER}/autoscale/status`, exampleAutoscaleStatus),
  read('/infrastructure/clusters/autoscale/defaults', exampleAutoscaleDefaults),
  read(`${CLUSTER}/maintenance-window`, exampleMaintenanceWindow),
  read(`${CLUSTER}/deferred-actions`, nothing),
  read(`${CLUSTER}/node-maintenance`, nothing),
  read(`${CLUSTER}/name-servers`, exampleNameServers),
  read('/backup-policies/cluster/:clusterId', nothing),
  read(
    '/infrastructure/clusters/:clusterId/resource-availability',
    exampleResourceAvailability,
  ),
  read('/clusters/:clusterId/dns-zone/issuers', exampleCertificateIssuers),
  read('/clusters/:clusterId/dns-zone/list', exampleClusterDnsZones),
  read('/clusters/:clusterId/dns-zone/system-status', exampleSystemDns),
  read('/clusters/:clusterId/dns-zone/:assignmentId/wildcard', exampleWildcard),
  read('/clusters/:clusterId/dns-zone/acme-resolvers', exampleAcmeResolvers),
  read('/clusters/:clusterId/endpoints', exampleEndpoints),
  read('/infrastructure/management-network', exampleFluiNetwork),
  read('/backups/platform/readiness', examplePlatformBackup),
  read('/backups/platform/rebuild', exampleRebuild),
  read('/clusters/:clusterId/backups/protection', exampleClusterProtection),
  read('/backup-policies/activity', nothing),
  read('/auth/agent-identities', nothing),
  read('/catalog/clusters/:clusterId/capabilities', exampleClusterCapabilities),

  read('/projects', exampleProjects),
  read('/clusters/:clusterId/applications', exampleApplications),
  read('/clusters/:clusterId/applications/grouped', exampleApplicationsGrouped),
  read('/applications/:id', exampleApplication),
  read('/applications/:id/revisions', exampleRevisions),
  read('/applications/:id/revisions/:revisionId', exampleRevision),
  read('/applications/:id/events', exampleApplicationEvents),
  read('/applications/:id/runtime', exampleRuntime),
  read('/applications/:id/availability', exampleAvailability),
  read('/applications/:id/backup-protection', exampleBackupProtection),
  read('/applications/:id/release', exampleRelease),
  read('/variables/applications/:appId', exampleAppVariables),
  read('/applications/:id/problems', exampleProblems),
  read('/applications/:id/crash-diagnoses', exampleCrashDiagnoses),
  read('/applications/:id/crash-diagnoses/:diagnosisId', exampleCrashDiagnosis),

  read('/logs', exampleLogs),
  read('/logs/overview', exampleLogOverview),
  read('/logs/events', exampleLogEvents),
  read(`${OBSERVED_APP}/logs`, exampleApplicationLogs),
  read(`${OBSERVED_APP}/logs/volume`, exampleApplicationLogVolume),
  read(`${OBSERVED_APP}/metrics`, exampleApplicationMetrics),
  read(`${OBSERVED_APP}/metrics/history`, exampleApplicationMetricsHistory),
  read(`${OBSERVED_APP}/traffic`, exampleApplicationTraffic),
  read(`${OBSERVED_APP}/traffic/history`, exampleApplicationTrafficHistory),
  read(`${OBSERVED_APP}/alerts`, exampleApplicationAlerts),
  read(`${OBSERVED_APP}/health-checks`, exampleHealthChecks),
  read(`${OBSERVED_APP}/capacity-advice`, exampleCapacityAdvice),
  read(`${OBSERVED}/health`, exampleClusterHealth),
  read(`${OBSERVED}/metrics`, exampleClusterMetrics),
  read(`${OBSERVED}/metrics/history`, exampleClusterMetricsHistory),
  read(`${OBSERVED}/applications/metrics`, exampleApplicationsMetrics),
  read(
    `${OBSERVED}/applications/metrics/history`,
    exampleApplicationsMetricsHistory,
  ),
  read(`${OBSERVED}/traffic`, exampleClusterTraffic),
  read('/fleet/metrics', exampleFleetMetrics),

  read('/showcase', nothing),
  read('/maintenance/notices', nothing),
  read('/app-migrations', nothing),
  read('/db-migrations', nothing),
  read('/full-migrations', nothing),
  read('/repositories', nothing),
  read('/catalog/building-blocks/:slug/reusable-instances', nothing),
  read('/operating-context', nothing),
  read('/operating-context/advice', exampleAdvice),
];

/**
 * The reads a visitor makes against this installation: who they are, what they
 * may do, the agent keys and calls that are their own, and what Flui publishes
 * about itself. None of them names an application, a server or another person.
 */
export const VISITOR_READS_FOR_REAL: readonly string[] = [
  '/auth/me',
  '/me/permissions',
  '/me/sections',
  '/version',
  '/health/**',
  '/sandbox/limits',
  '/sandbox/session',
  '/sandbox/space',
  '/sandbox/space/estimate',
  '/sandbox/visitor/upgrade/providers',
  '/templates',
  '/images/profiles',
  '/catalog',
  '/catalog/:slug',
  '/catalog/:slug/yaml',
  '/catalog/building-blocks',
  '/auth/api-key-groups',
  '/auth/api-keys',
  '/auth/agent-skill',
  '/agent/proposals',
  '/agent/proposals/:id',
  '/agent/concessions',
  '/agent/activity',
  '/agent/activity/identities',
  '/agent/activity/:id',
  '/management/providers/:provider/logo',
  '/assistant/v1/info',
  '/assistant/v1/recommendations',
  '/assistant/v1/usage',
  '/repositories/github/setup/status',
  '/repositories/github/status',
];

/**
 * Reads whose handler answers a visitor from the example world by itself, so
 * that the answer still goes through mask mode.
 */
export const VISITOR_EXAMPLE_HANDLERS: readonly string[] = [
  '/topology',
  '/topology/stream',
];

export function findVisitorStandIn(
  verb: string,
  path: string,
  route = false,
  params?: SandboxStandInParams,
): SandboxStandInRule | undefined {
  return (
    SHOWCASE_STAND_INS.find(
      (rule) =>
        rule.verbs.includes(verb.toUpperCase() as HttpVerb) &&
        routeMatches(rule.pattern, path, route),
    ) ?? findSandboxStandIn(verb, path, route, params)
  );
}

export const isVisitorReadForReal = (path: string, route = false): boolean =>
  [...VISITOR_READS_FOR_REAL, ...VISITOR_EXAMPLE_HANDLERS].some((pattern) =>
    routeMatches(pattern, path, route),
  );

/** Every read a visitor may make, as `/sandbox/limits` tells the interface. */
export const visitorReads = (): string[] => [
  ...new Set([
    ...SHOWCASE_STAND_INS.map((rule) => rule.pattern),
    ...SANDBOX_STAND_INS.filter((rule) => rule.verbs.includes('GET')).map(
      (rule) => rule.pattern,
    ),
    ...VISITOR_READS_FOR_REAL,
    ...VISITOR_EXAMPLE_HANDLERS,
  ]),
];

/** The one cluster a visitor can name; any other id is answered as unknown. */
export const isExampleCluster = (id: string): boolean => id === CLUSTER_ID;

export const SANDBOX_NOT_IN_SHOWCASE_CODE = 'SANDBOX_NOT_IN_SHOWCASE';
export const SANDBOX_NOT_IN_SHOWCASE_MESSAGE =
  'This page is not part of the read-only demo, which shows example data only.';
