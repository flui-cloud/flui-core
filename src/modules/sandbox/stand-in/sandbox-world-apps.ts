/** The applications of the example cluster, as their own pages read them. */
import { NotFoundException } from '@nestjs/common';
import { ApplicationResponseDto } from '../../applications/dto/application-response.dto';
import { AppEventType } from '../../applications/enums/app-event-type.enum';
import { ApplicationCategory } from '../../applications/enums/application-category.enum';
import { ApplicationExposure } from '../../applications/enums/application-exposure.enum';
import { ApplicationKind } from '../../applications/enums/application-kind.enum';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { ReconciliationStatus } from '../../infrastructure/shared/enums/reconciliation-status.enum';
import { APP_TAB } from '../../iam/constants/iam-tabs';
import {
  CLUSTER_ID,
  CLUSTER_NAME,
  daysAgo,
  hoursAgo,
  mark,
  SandboxStandInQuery,
  ZONE_NAME,
} from './sandbox-world-core';
import {
  findExampleApp,
  limitMbOf,
  namespaceOf,
  podsOf,
  PRODUCTION_APPS,
} from './sandbox-world-pulse';
import {
  exampleProjectOf,
  WORLD_LINKS,
  WORLD_PROJECTS,
  WORLD_STACKS,
  WorldApp,
} from './sandbox-world-topology-data';

type Params = Record<string, string | undefined>;

export const EXAMPLE_NOT_FOUND = 'Not found in this demo.';

/** The same answer for something of another person's and something that never existed. */
export function notInExampleWorld(): NotFoundException {
  return new NotFoundException(EXAMPLE_NOT_FOUND);
}

export function requireExampleApp(params?: Params): WorldApp {
  const app = findExampleApp(params?.appId ?? params?.id);
  if (!app) throw notInExampleWorld();
  return app;
}

/** The pages of an example application that have something to show. */
const EXAMPLE_TABS = [
  APP_TAB.DIAGNOSES,
  APP_TAB.OVERVIEW,
  APP_TAB.MONITORING,
  APP_TAB.LOGS,
  APP_TAB.REVISIONS,
];

const WORKLOAD_KIND = {
  deployment: 'Deployment',
  statefulset: 'StatefulSet',
  daemonset: 'DaemonSet',
} as const;

const RELEASES: Record<string, string[]> = {
  storefront: ['2.8.1', '2.8.0', '2.7.4'],
  api: ['1.19.0', '1.18.2'],
  worker: ['1.19.0', '1.18.2'],
  docs: ['41', '40'],
};
const CATALOGUE_IMAGES: Record<string, string> = {
  postgres: 'postgres:17.5',
  redis: 'redis:8.0',
  meilisearch: 'getmeili/meilisearch:v1.15',
  umami: 'ghcr.io/umami-software/umami:2.18',
};
/** Days since each release of the shop's own code went out, newest first. */
export const RELEASED_DAYS_AGO = [2, 9, 23];

export const imagesOf = (app: WorldApp): string[] =>
  RELEASES[app.slug]?.map(
    (tag) => `registry.${ZONE_NAME}/${app.slug}:${tag}`,
  ) ?? [CATALOGUE_IMAGES[app.slug]];

const revisionIdOf = (app: WorldApp, number: number): string =>
  `example-revision-${app.slug}-${number}`;

const urlOf = (app: WorldApp): string | undefined => {
  const route = WORLD_LINKS.find((l) => l.from === null && l.to === app.id);
  return route?.host ? `https://${route.host}/` : undefined;
};

export function exampleApplicationDto(
  app: WorldApp,
  now: number,
): ApplicationResponseDto {
  const images = imagesOf(app);
  const revisionId = revisionIdOf(app, images.length);
  const deployed = new Date(daysAgo(now, RELEASED_DAYS_AGO[0]));
  const stack = WORLD_STACKS.find((s) => s.key === app.stack);
  const isPublic = app.exposure === 'public';
  return mark({
    id: app.id,
    name: app.name,
    slug: app.slug,
    category: ApplicationCategory.USER,
    kind:
      app.category === 'database' || app.category === 'cache'
        ? ApplicationKind.DATABASE
        : ApplicationKind.APPLICATION,
    sourceType: ApplicationSourceType.DOCKER_IMAGE,
    clusterId: CLUSTER_ID,
    projectId: exampleProjectOf(app),
    k8sNamespace: namespaceOf(app),
    status: ApplicationStatus.RUNNING,
    reconciliationStatus: ReconciliationStatus.IN_SYNC,
    lastReconciliationAt: new Date(now - 90_000),
    sourceConfig: {},
    env: [],
    resources: {
      requests: { cpu: `${app.cpuM}m`, memory: `${app.ramMb}Mi` },
      limits: { cpu: `${app.cpuM * 2}m`, memory: `${limitMbOf(app)}Mi` },
    },
    scaling: {},
    replicas: podsOf(app).length,
    port: app.port,
    udpPorts: null,
    currentRevisionId: revisionId,
    activeRevisionId: revisionId,
    imageRef: images[0],
    startCommand: null,
    systemProtected: false,
    autoDeploy: false,
    deployOnPush: false,
    exposure: app.exposure as ApplicationExposure,
    url: urlOf(app),
    endpointStatus: isPublic ? ReconciliationStatus.IN_SYNC : undefined,
    workloadKind: WORKLOAD_KIND[app.workload],
    persistenceScope: 'shared' as const,
    dedicatedNodeName: null,
    allowMasterPlacement: false,
    labels: {},
    metadata: {},
    lastDeployedAt: deployed,
    composedAppName: stack?.name,
    isPrimary: stack ? stack.primary === app.slug : undefined,
    access: {
      tabs: EXAMPLE_TABS,
      readOnly: true,
      showcase: false,
      dataAccess: true,
    },
    createdAt: new Date(daysAgo(now, 25)),
    updatedAt: deployed,
  });
}

export const exampleApplications = (now: number) =>
  PRODUCTION_APPS.map((app) => exampleApplicationDto(app, now));

const AVAILABLE = ['monitoring', 'logs'].map((key) =>
  mark({ key, state: 'available', reason: null }),
);

export const exampleApplication = (
  now: number,
  _query?: SandboxStandInQuery,
  params?: Params,
) =>
  mark({
    ...exampleApplicationDto(requireExampleApp(params), now),
    availability: AVAILABLE,
  });

/** Whether losing a server stops it: two copies here sit on two servers. */
export function exampleAvailability(
  _now: number,
  _query?: SandboxStandInQuery,
  params?: Params,
) {
  const app = requireExampleApp(params);
  const spread = Object.keys(app.on).length > 1;
  return mark({
    highlyAvailable: spread,
    reasons: spread
      ? []
      : [{ code: 'single_replica', message: 'It runs as one copy' }],
  });
}

export function exampleBackupProtection(
  _now: number,
  _query?: SandboxStandInQuery,
  params?: Params,
) {
  const app = requireExampleApp(params);
  return mark({
    applicationId: app.id,
    protectedOffCluster: false,
    policies: [],
    coverage: {
      applicationId: app.id,
      name: app.name,
      slug: app.slug,
      kind: 'APPLICATION',
      category: 'user',
      clusterId: CLUSTER_ID,
      clusterName: CLUSTER_NAME,
      holdsData: false,
      dataReasons: [],
      coverage: 'unprotected',
      reason: 'no_policy',
      alarm: false,
      policy: null,
      coveringPolicies: 0,
      lastSuccessAt: null,
      protectedUntil: null,
      protectPath: null,
      applicationPath: `/apps/applications/${app.id}`,
      pending: null,
      decision: null,
    },
    lastBackupSizeBytes: null,
    beforeDeploy: {
      applicationId: app.id,
      enabled: false,
      required: false,
      takes: { restorePoint: false, dump: false, volumes: false },
    },
  });
}

/** No release is under way, which the real route says with an empty answer. */
export function exampleRelease(
  _now: number,
  _query?: SandboxStandInQuery,
  params?: Params,
) {
  requireExampleApp(params);
  return null;
}

export function exampleAppVariables(
  _now: number,
  _query?: SandboxStandInQuery,
  params?: Params,
) {
  const app = requireExampleApp(params);
  return mark({
    name: app.slug,
    type: 'all',
    scope: 'app',
    data: {},
    sensitiveKeys: [],
    pendingKeys: [],
    sources: {},
    resourceVersions: {},
  });
}

export function exampleApplicationsGrouped(now: number) {
  const row = (components: ApplicationResponseDto[], name: string) => {
    const [first] = components;
    const face = components.find((c) => c.isPrimary) ?? first;
    return mark({
      id: face.id,
      type: components.length > 1 ? 'composed' : 'standalone',
      name,
      slug: face.slug,
      status: face.status,
      category: face.category,
      clusterId: face.clusterId,
      componentCount: components.length,
      replicas: components.reduce((sum, c) => sum + c.replicas, 0),
      components,
      createdAt: face.createdAt,
      updatedAt: face.updatedAt,
    });
  };
  const all = exampleApplications(now);
  const stacks = WORLD_STACKS.map((stack) => ({
    name: stack.name,
    members: all.filter((dto) => findExampleApp(dto.id)?.stack === stack.key),
  })).filter((stack) => stack.members.length > 0);
  const alone = all.filter((dto) => !findExampleApp(dto.id)?.stack);
  return [
    ...stacks.map((stack) => row(stack.members, stack.name)),
    ...alone.map((dto) => row([dto], dto.name)),
  ];
}

export function exampleRevisions(
  now: number,
  _query?: SandboxStandInQuery,
  params?: Params,
) {
  const app = requireExampleApp(params);
  const images = imagesOf(app);
  return images.map((imageRef, index) =>
    mark({
      id: revisionIdOf(app, images.length - index),
      revisionNumber: images.length - index,
      eventType: AppEventType.DEPLOY,
      status: ApplicationStatus.RUNNING,
      imageRef,
      changeMetadata: {},
      replicas: podsOf(app).length,
      buildId: null,
      createdAt: daysAgo(now, RELEASED_DAYS_AGO[index]),
    }),
  );
}

export function exampleRevision(
  now: number,
  query?: SandboxStandInQuery,
  params?: Params,
) {
  const found = exampleRevisions(now, query, { id: params?.id }).find(
    (revision) => revision.id === params?.revisionId,
  );
  if (!found) throw notInExampleWorld();
  return found;
}

/** The public addresses of the example cluster, with certificates in order. */
export function exampleEndpoints(now: number) {
  return PRODUCTION_APPS.filter((app) => app.exposure === 'public').map((app) =>
    mark({
      id: `example-endpoint-${app.slug}`,
      applicationId: app.id,
      clusterId: CLUSTER_ID,
      endpointType: 'external',
      hostnameMode: 'custom',
      fqdn: WORLD_LINKS.find((l) => l.from === null && l.to === app.id)?.host,
      certChallenge: 'http-01',
      certificateRequired: true,
      certificateProvider: 'letsencrypt-prod',
      certificateStatus: 'issued',
      certificateMessage: null,
      certificateExpiresAt: daysAgo(now, -61),
      tlsEnabled: true,
      reconciliationStatus: 'IN_SYNC',
      lastReconciliationAt: hoursAgo(now, 1),
      createdAt: daysAgo(now, 25),
      updatedAt: daysAgo(now, 2),
    }),
  );
}

export function exampleProjects(now: number) {
  return WORLD_PROJECTS.map((project) => {
    const apps = PRODUCTION_APPS.filter(
      (app) => exampleProjectOf(app) === project.id,
    );
    return mark({
      ...project,
      description: null,
      color: null,
      ownerUserId: null,
      applicationCount: apps.length,
      createdAt: daysAgo(now, 25),
      updatedAt: daysAgo(now, 2),
    });
  });
}
