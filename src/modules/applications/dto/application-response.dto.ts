import { AppUdpPortDto } from './create-application.dto';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PromotedFromDto } from './application-promotion.dto';
import {
  AVAILABILITY_KEYS,
  AvailabilityKey,
  AvailabilityState,
} from '../utils/app-availability.util';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { ApplicationCategory } from '../enums/application-category.enum';
import { ApplicationKind } from '../enums/application-kind.enum';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { ApplicationStatus } from '../enums/application-status.enum';
import { ApplicationExposure } from '../enums/application-exposure.enum';
import { ReconciliationStatus } from '../../infrastructure/shared/enums/reconciliation-status.enum';
import { CertificateStatus } from '../../providers/interfaces/certificate-provider.interface';
import { ApplicationResourceKind } from '../enums/application-resource-kind.enum';
import { ApplicationResourceStatus } from '../enums/application-resource-status.enum';
import { AppEventType, AppEventActorType } from '../enums/app-event-type.enum';
import type { AppEventActor } from '../enums/app-event-type.enum';
import { ApplicationResources } from '../interfaces/source-config.interface';

export class ContainerResourcesDto {
  @ApiPropertyOptional({ example: '100m' })
  cpu?: string;

  @ApiPropertyOptional({ example: '128Mi' })
  memory?: string;
}

export class ContainerDetailDto {
  @ApiProperty()
  name: string;

  @ApiProperty({ example: 'nginx:1.25' })
  image: string;

  @ApiProperty({ type: ContainerResourcesDto })
  requests: ContainerResourcesDto;

  @ApiProperty({ type: ContainerResourcesDto })
  limits: ContainerResourcesDto;

  @ApiPropertyOptional({
    type: ContainerResourcesDto,
    description: 'Current usage from metrics-server',
  })
  usage?: ContainerResourcesDto;
}

export class ReplicaInfoDto {
  @ApiPropertyOptional()
  desired?: number;

  @ApiPropertyOptional()
  ready?: number;

  @ApiPropertyOptional()
  available?: number;

  @ApiPropertyOptional()
  unavailable?: number;

  @ApiPropertyOptional()
  updated?: number;
}

export class AppResourceResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ enum: ApplicationResourceKind })
  kind: ApplicationResourceKind;

  @ApiProperty()
  name: string;

  @ApiProperty()
  namespace: string;

  @ApiProperty()
  apiVersion: string;

  @ApiProperty({ enum: ApplicationResourceStatus })
  status: ApplicationResourceStatus;

  @ApiProperty({ enum: ReconciliationStatus })
  reconciliationStatus: ReconciliationStatus;

  @ApiPropertyOptional()
  lastObservedAt?: Date;

  @ApiPropertyOptional()
  errorMessage?: string;

  @ApiPropertyOptional()
  metadata?: Record<string, string>;

  @ApiPropertyOptional({
    type: ReplicaInfoDto,
    description: 'Replica counts (Deployment/StatefulSet/DaemonSet)',
  })
  replicas?: ReplicaInfoDto;

  @ApiPropertyOptional({
    type: [ContainerDetailDto],
    description: 'Container specs with requests/limits and live usage',
  })
  containers?: ContainerDetailDto[];

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}

export class AppActorDto {
  @ApiProperty({ enum: AppEventActorType })
  type: AppEventActorType;

  @ApiPropertyOptional()
  id?: string;

  @ApiPropertyOptional()
  name?: string;
}

export class RevisionContainerImageDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  container: string;

  @ApiProperty({ description: 'It ran before the application started.' })
  @Sensitivity(Sensitivity.PUBLIC)
  init: boolean;

  @ApiProperty()
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  imageRef: string;

  @ApiProperty({ nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  digest: string | null;
}

export const UNKNOWN_IMAGE_NOTE =
  'The exact image this version ran is not known, so it cannot be copied or promoted. The next deploy records it.';

export class AppRevisionResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ enum: AppEventType })
  eventType: AppEventType;

  @ApiPropertyOptional({ type: AppActorDto })
  actor?: AppEventActor;

  @ApiProperty()
  changeMetadata: Record<string, unknown>;

  @ApiPropertyOptional({
    description: 'Set only for DEPLOY and ROLLBACK events',
  })
  revisionNumber?: number;

  @ApiPropertyOptional()
  imageRef?: string;

  @ApiProperty({
    nullable: true,
    description:
      'Digest (sha256:...) of the image that ran. Null when it is not known: see imageDigestNote.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  imageDigest: string | null;

  @ApiPropertyOptional({
    description: 'What an unknown digest means for this version.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  imageDigestNote?: string;

  @ApiPropertyOptional({
    type: [RevisionContainerImageDto],
    description: 'Every container of the release with the image it ran.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  containerImages?: RevisionContainerImageDto[];

  @ApiPropertyOptional()
  commitSha?: string;

  @ApiPropertyOptional()
  chartVersion?: string;

  @ApiPropertyOptional({ description: 'Resources snapshot at deploy time' })
  resourcesSnapshot?: ApplicationResources;

  @ApiPropertyOptional({
    type: [String],
    description: 'Env var key names present at deploy time (no values)',
  })
  envKeys?: string[];

  @ApiPropertyOptional()
  replicas?: number;

  @ApiProperty({ enum: ApplicationStatus })
  status: ApplicationStatus;

  @ApiPropertyOptional()
  errorMessage?: string;

  @ApiPropertyOptional()
  deployedBy?: string;

  @ApiPropertyOptional()
  operationId?: string;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'Build that produced this revision. Null for image-ref deploys.',
  })
  buildId: string | null;

  @ApiPropertyOptional()
  rollbackReason?: string;

  @ApiPropertyOptional({
    type: PromotedFromDto,
    description:
      'Set when this image was promoted from another application, and on a rollback to such a version.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  promotedFrom?: PromotedFromDto;

  @ApiProperty()
  createdAt: Date;
}

export class AppAuditEventSummaryDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ enum: AppEventType })
  eventType: AppEventType;

  @ApiPropertyOptional({ type: AppActorDto })
  actor?: AppEventActor;

  @ApiProperty()
  changeMetadata: Record<string, unknown>;

  @ApiPropertyOptional({
    description: 'Set only for DEPLOY and ROLLBACK events',
  })
  revisionNumber?: number;

  @ApiPropertyOptional()
  imageRef?: string;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'Digest (sha256:...) of the image a deploy or a rollback ran. Null when it is not known.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  imageDigest?: string | null;

  @ApiPropertyOptional({
    nullable: true,
    description: 'Commit that image was built from, when it is on record.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  commitSha?: string | null;

  @ApiProperty()
  createdAt: Date;
}

export class AppOperationResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ example: 'deploy_application' })
  operationType: string;

  @ApiProperty({ example: 'COMPLETED' })
  status: string;

  @ApiProperty({ example: 75 })
  progress: number;

  @ApiPropertyOptional()
  currentStep?: string;

  @ApiProperty()
  currentStepIndex: number;

  @ApiProperty()
  totalSteps: number;

  @ApiPropertyOptional()
  errorMessage?: string;

  @ApiPropertyOptional()
  imageRef?: string;

  @ApiPropertyOptional({ example: 'sha256:...' })
  digest?: string | null;

  @ApiPropertyOptional()
  startedAt?: Date;

  @ApiPropertyOptional()
  completedAt?: Date;

  @ApiProperty()
  createdAt: Date;
}

/**
 * What the caller may do with this application. Reported so the interface can
 * stop offering doors that are locked — every route behind these tabs is guarded
 * on its own, and hiding one has never been what stops a request.
 */
export class ApplicationAccessDto {
  @ApiProperty({
    isArray: true,
    example: ['overview', 'monitoring', 'logs'],
    description:
      'Tabs the caller’s permissions allow on this application. The client intersects this with the tabs that make sense for the application’s shape.',
  })
  tabs: string[];

  @ApiProperty({
    description:
      'True when the caller may read this application but not change it.',
  })
  readOnly: boolean;

  @ApiProperty({
    description:
      'True when this application is part of the shared showcase — run by the platform’s operators and shown to others read-only. Label it as such; unlabelled content inside someone’s own space reads as a failure of isolation.',
  })
  showcase: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'False when the caller may see this application but not its data — logs, variable values, consoles, backups. The values are then not sent.',
  })
  dataAccess: boolean;
}

export class AvailabilityEntryDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: AVAILABILITY_KEYS })
  key: AvailabilityKey;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: ['available', 'disabled', 'hidden'] })
  state: AvailabilityState;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    description: 'Why it is off, in words a person can act on',
  })
  reason: string | null;
}

export class ApplicationResponseDto {
  @ApiProperty()
  id: string;

  @ApiPropertyOptional({
    description:
      'Only after a change to the settings: they were saved, but the release that would apply them was not started, and this says why.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notApplied?: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  slug: string;

  @ApiPropertyOptional()
  description?: string;

  @ApiProperty({ enum: ApplicationCategory })
  category: ApplicationCategory;

  @ApiProperty({
    enum: ApplicationKind,
    description: 'Macro-category that drives top-level menu placement.',
  })
  kind: ApplicationKind;

  @ApiProperty({ enum: ApplicationSourceType })
  sourceType: ApplicationSourceType;

  @ApiProperty()
  clusterId: string;

  @ApiPropertyOptional({
    nullable: true,
    description: 'Owning project id (null if unassigned)',
  })
  projectId?: string | null;

  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  @ApiProperty()
  k8sNamespace: string;

  @ApiProperty({ enum: ApplicationStatus })
  status: ApplicationStatus;

  @ApiProperty({ enum: ReconciliationStatus })
  reconciliationStatus: ReconciliationStatus;

  @ApiPropertyOptional()
  lastReconciliationAt?: Date;

  @ApiPropertyOptional()
  reconciliationError?: string;

  @ApiProperty()
  sourceConfig: Record<string, any>;

  @ApiProperty()
  env: Array<{
    name: string;
    value: string;
    secret?: boolean;
    /** Declared but not delivered yet — the masked value is a placeholder, not a stored secret. */
    pending?: boolean;
    /** The caller may see the application but not its data: the value is not sent. */
    withheld?: boolean;
  }>;

  @ApiProperty()
  resources: Record<string, any>;

  @ApiProperty()
  scaling: Record<string, any>;

  @ApiProperty()
  replicas: number;

  @ApiPropertyOptional()
  port?: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    type: () => [AppUdpPortDto],
    nullable: true,
    description:
      'Public UDP ports published on the node. Whether each is open: GET /applications/:id/udp-ports.',
  })
  udpPorts?: AppUdpPortDto[] | null;

  @ApiPropertyOptional()
  currentRevisionId?: string;

  @ApiPropertyOptional()
  imageRef?: string;

  @ApiPropertyOptional({
    description:
      'Effective container start command. Null = use image CMD. User-overridable.',
  })
  startCommand?: string | null;

  @ApiPropertyOptional()
  userId?: string;

  @ApiProperty()
  systemProtected: boolean;

  @ApiProperty({
    default: false,
    description: 'When true, new builds automatically trigger a deploy',
  })
  autoDeploy: boolean;

  @ApiProperty({
    default: false,
    description:
      'Continuous auto-deploy policy (git_build apps): when true, a successful ' +
      'CI build on a new commit automatically rolls out the new image.',
  })
  deployOnPush: boolean;

  @ApiProperty({
    enum: ApplicationExposure,
    default: ApplicationExposure.PUBLIC,
    description:
      'How the app is reached. "public" exposes the app via Ingress + Certificate + DNS on a public hostname (external endpoint with its own domain). "internal" means no public exposure: only Deployment + Service ClusterIP exist, and the app is reachable only from the Flui dashboard through the ForwardAuth proxy. Frontend should hide the DNS / domain / certificate tabs when this is "internal".',
  })
  exposure: ApplicationExposure;

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER, { screenOnly: true })
  @ApiPropertyOptional({
    description:
      'Fully-qualified public access URL for a `public` app, composed from the app endpoint hostname as `https://<fqdn><entrypointPath>`. This is the real, authoritative link — consumers (dashboard "Open" button, the assistant) MUST use it verbatim and never reconstruct it from the slug. Undefined for internal apps (use `internalUrl`) and for public apps whose endpoint is not provisioned yet.',
    example: 'https://catalog-app.flui.cloud/',
  })
  url?: string;

  @ApiPropertyOptional({
    enum: ReconciliationStatus,
    description:
      'Reconciliation state of the public endpoint that backs `url` — whether the DNS record, the Ingress and the certificate were actually applied. "IN_SYNC" is a precondition for `url` being populated, not a guarantee: a certificate still being issued also withholds it (see `endpointCertificateStatus`). In any other state the hostname exists but nothing serves it yet, so treat the app as not publicly reachable and show this instead of a link. Undefined for internal apps and for apps with no endpoint.',
    example: ReconciliationStatus.IN_SYNC,
  })
  endpointStatus?: ReconciliationStatus;

  @ApiPropertyOptional({
    enum: CertificateStatus,
    description:
      'State of the TLS certificate that fronts `url`. While it is "issuing" or "pending" the hostname resolves but HTTPS is not yet answerable, so `url` is withheld and this says why — the app is minutes away, not broken. Undefined for endpoints that never reported one.',
    example: CertificateStatus.VALID,
  })
  endpointCertificateStatus?: CertificateStatus;

  @ApiPropertyOptional({
    description:
      'Why the public endpoint is not serving, when `endpointStatus` is ERROR — e.g. a missing DNS-01 ClusterIssuer or an unreachable DNS provider. Safe to show to the user verbatim; it names the misconfiguration to fix.',
    example:
      'Cluster has no ready wildcard ClusterIssuer. Configure the DNS-01 issuer before enabling wildcard certificates.',
  })
  endpointError?: string;

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER, { screenOnly: true })
  @ApiPropertyOptional({
    description:
      'Fully-qualified URL the dashboard should use for the "Open" button when this is an internal app. Composed as `https://<slug>.internal.<clusterZone><entrypointPath>`. Populated only on detail responses (GET /applications/:id and after-create/after-update flows) and only when the cluster currently supports internal hosting (capabilities.hasInternalHosting === true). Undefined for public apps and for internal apps on clusters that do not yet have internal hosting configured — in the latter case the FE must keep the button disabled.',
    example: 'https://pgweb.internal.flui.cloud/',
  })
  internalUrl?: string;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'ID of the currently active revision (alias of currentRevisionId)',
  })
  activeRevisionId: string | null;

  @ApiProperty({
    enum: ['Deployment', 'StatefulSet', 'DaemonSet'],
    description:
      'Kubernetes workload kind generated by Flui. Most apps are Deployments; building-block apps with volumes use StatefulSet so the PVC follows the pod identity.',
  })
  workloadKind: 'Deployment' | 'StatefulSet' | 'DaemonSet';

  @ApiProperty({
    enum: ['shared', 'dedicated'],
    description:
      'Where the app\'s storage lives. "shared" lets the PVC ride on the cluster-wide flui-shared volume (works on any node). "dedicated" pins the pod to one node so the PVC uses local disk on that node — required by databases that need real fsync/locking guarantees.',
  })
  persistenceScope: 'shared' | 'dedicated';

  @ApiPropertyOptional({
    nullable: true,
    description:
      'When persistenceScope=dedicated, the Kubernetes node name the pod is pinned to. Null until the deploy auto-assigns the worker with the most free capacity.',
  })
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  dedicatedNodeName?: string | null;

  @ApiProperty({
    description:
      'When persistenceScope=dedicated, whether the app may schedule on the master (control-plane) node instead of a worker. Defaults to false.',
  })
  allowMasterPlacement: boolean;

  @ApiProperty()
  labels: Record<string, string>;

  @ApiProperty()
  metadata: Record<string, string>;

  @ApiPropertyOptional()
  lastDeployedAt?: Date;

  @ApiPropertyOptional()
  buildPath?: string;

  @ApiPropertyOptional()
  frameworkConfirmed?: string;

  @ApiPropertyOptional()
  workflowRunId?: string;

  @ApiPropertyOptional({
    description:
      'Fully-qualified HTML URL of the workflow run on GitHub, cached when the ' +
      'run is first observed. Frontend can link to this directly without ' +
      'resolving owner/repo itself.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  workflowRunUrl?: string;

  @ApiPropertyOptional({
    description:
      'Timestamp at which the application entered AWAITING_BUILD. Useful to ' +
      'render "building for Xm" and to warn the user when approaching the ' +
      '30-minute build timeout.',
  })
  buildStartedAt?: Date;

  @ApiPropertyOptional({
    description:
      'Snapshot of the GitHub Actions workflow status from the last watcher ' +
      'tick. Frontend should render build-phase UI from this, not from ' +
      'GET /workflow-status (which is a non-canonical pass-through).',
    enum: ['queued', 'in_progress', 'completed'],
  })
  lastBuildStatus?: string;

  @ApiPropertyOptional({
    description:
      'Cached conclusion of the last completed workflow run. Null while the ' +
      'build is still queued or in progress.',
    enum: ['success', 'failure', 'cancelled'],
  })
  lastBuildConclusion?: string;

  @ApiPropertyOptional({
    type: AppOperationResponseDto,
    description: 'Most recent deploy/build operation for this application',
  })
  lastOperation?: AppOperationResponseDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    type: [AvailabilityEntryDto],
    description:
      'Which tabs and actions make sense in the state the application is in: `available`, `disabled` with the reason, or `hidden`. The routes that act refuse with the same reason.',
  })
  availability?: AvailabilityEntryDto[];

  @ApiPropertyOptional({
    description:
      'Catalog slug when this app was installed via the catalog (e.g. "postgresql", "vaultwarden"). Undefined for apps created outside the catalog. Drives the "Installed · N" badge and "Your instances" cross-reference on the catalog pages.',
    example: 'postgresql',
  })
  catalogSlug?: string;

  @ApiPropertyOptional({
    description:
      'Id of the CatalogInstallEntity that created this app. Use it to deep-link from the application detail page back to its catalog install (progress, linked clients, uninstall flow). Undefined for non-catalog apps.',
  })
  catalogInstallId?: string;

  @ApiPropertyOptional({
    description:
      'Catalog version pinned at install time (mirrors metadata.version of the manifest). Compare against the current catalog definition version to flag "update available". Undefined for non-catalog apps.',
    example: '16',
  })
  catalogVersion?: string;

  @ApiPropertyOptional({
    description:
      'Set only within a composed-app group response: true for the component that is the face of the stack (owns the public endpoint). Undefined in flat listings.',
  })
  isPrimary?: boolean;

  @ApiPropertyOptional({
    description:
      'Set only within a composed-app group response: the stack display name (e.g. "Nextcloud") this component belongs to. Undefined in flat listings.',
  })
  composedAppName?: string;

  @ApiPropertyOptional({
    description:
      'Set only within a saved stack in the grouped response: the name this component has in the stack. Undefined in flat listings.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  componentName?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'The temporary instance of a stack this application was made for. Undefined for a permanent one.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  stackInstanceId?: string;

  @ApiPropertyOptional({
    type: ApplicationAccessDto,
    description:
      'Present on the read paths the interface drives (one application, and a cluster’s list). Absent elsewhere rather than guessed.',
  })
  access?: ApplicationAccessDto;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}

export class DeployOperationDto {
  @ApiProperty({ example: 'uuid-operation-id' })
  id: string;

  @ApiProperty({ example: 'pending' })
  status: string;

  @ApiProperty({ example: 5 })
  totalSteps: number;

  @ApiProperty({ example: 'deploy_application' })
  operationType: string;
}

export class CreateApplicationResponseDto {
  @ApiProperty({ type: ApplicationResponseDto })
  application: ApplicationResponseDto;

  @ApiPropertyOptional({
    type: DeployOperationDto,
    description:
      'Present when autoDeploy: true was requested or buildId was provided',
    nullable: true,
  })
  operation: DeployOperationDto | null;

  @ApiPropertyOptional({
    description:
      'ID of the first revision created when building from a standalone build',
    nullable: true,
  })
  firstRevisionId?: string | null;
}

export class RemovedServiceDto {
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ example: 'db' })
  name: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 'postgresql' })
  block: string;
}

export class KeptServiceDto extends RemovedServiceDto {
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ description: 'Why it was left.' })
  reason: string;
}

export class DeleteApplicationResponseDto {
  @ApiProperty({ type: DeployOperationDto })
  operation: DeployOperationDto;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    type: [RemovedServiceDto],
    description:
      'Databases and other services the application created for itself, ' +
      'removed with it together with their data.',
  })
  servicesRemoved: RemovedServiceDto[];

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    type: [KeptServiceDto],
    description:
      'Services the application created for itself that are left running, ' +
      'with their data.',
  })
  servicesKept: KeptServiceDto[];
}
