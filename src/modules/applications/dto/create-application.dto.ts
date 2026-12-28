import {
  IsString,
  IsOptional,
  IsEnum,
  IsIn,
  IsInt,
  IsBoolean,
  IsArray,
  IsObject,
  IsUUID,
  Min,
  Max,
  ValidateNested,
  MaxLength,
  Matches,
  ArrayMaxSize,
} from 'class-validator';
import { CompanionsSpec } from '../services/application-manifest-generator.service';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { Type } from 'class-transformer';
import { ApplicationCategory } from '../enums/application-category.enum';
import { ApplicationKind } from '../enums/application-kind.enum';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { ApplicationExposure } from '../enums/application-exposure.enum';
import {
  APP_UDP_PORT_MAX,
  APP_UDP_PORT_MIN,
} from '../../../common/net/public-udp';
import {
  ApplicationHealthProbe,
  ApplicationSecurityContext,
  ApplicationVolume,
} from '../interfaces/source-config.interface';

class ExternalSecretRefDto {
  @ApiProperty()
  @IsString()
  secretName: string;

  @ApiProperty()
  @IsString()
  key: string;
}

class EnvVarDto {
  @ApiProperty({ example: 'NODE_ENV' })
  @IsString()
  name: string;

  @ApiProperty({ example: 'production' })
  @IsString()
  value: string;

  @ApiPropertyOptional({
    example: false,
    description: 'If true, value is encrypted at rest',
  })
  @IsOptional()
  secret?: boolean;

  @ApiPropertyOptional({
    description:
      'When set, the env is rendered as a K8s secretKeyRef to an externally-owned Secret (e.g. a catalog building block). Flui never stores or reads the value — the pod resolves it at start time. Used by catalog client linking.',
    type: ExternalSecretRefDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ExternalSecretRefDto)
  externalSecretRef?: ExternalSecretRefDto;
}

class ResourceLimitDto {
  @ApiPropertyOptional({ example: '100m' })
  @IsOptional()
  @IsString()
  request?: string;

  @ApiPropertyOptional({ example: '500m' })
  @IsOptional()
  @IsString()
  limit?: string;
}

class ApplicationResourcesDto {
  @ApiPropertyOptional()
  @IsOptional()
  @ValidateNested()
  @Type(() => ResourceLimitDto)
  cpu?: ResourceLimitDto;

  @ApiPropertyOptional()
  @IsOptional()
  @ValidateNested()
  @Type(() => ResourceLimitDto)
  memory?: ResourceLimitDto;

  @ApiPropertyOptional({
    description:
      "What the container may write outside a volume — its writable layer, its logs and any emptyDir. Unlike the size declared on a volume, which is not enforced, this one the kubelet enforces: a container past its limit is evicted. What fills up is the node's own disk, which also holds k3s, its datastore, the images and the logs, so this is not about disturbing neighbours. Defaults apply when it is left out; the request is not a reservation, only what the scheduler counts and what decides who is evicted first when the node itself runs low.",
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ResourceLimitDto)
  ephemeralStorage?: ResourceLimitDto;
}

class ApplicationScalingDto {
  @ApiProperty({ example: false })
  enabled: boolean;

  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  minReplicas?: number;

  @ApiPropertyOptional({ example: 5 })
  @IsOptional()
  @IsInt()
  @Min(1)
  maxReplicas?: number;

  @ApiPropertyOptional({ example: 80 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  targetCPU?: number;

  @ApiPropertyOptional({ example: 80 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  targetMemory?: number;
}

export class AppServicePortDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 'http' })
  @IsString()
  @Matches(/^[a-z][a-z0-9-]{0,14}$/, {
    message:
      'A port name is a lowercase letter followed by up to 14 lowercase letters, digits or hyphens',
  })
  name: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 5280 })
  @IsInt()
  @Min(1)
  @Max(65535)
  port: number;
}

export class AppUdpPortDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 'media' })
  @IsString()
  @Matches(/^[a-z][a-z0-9-]{0,14}$/, {
    message:
      'A UDP port name is a lowercase letter followed by up to 14 lowercase letters, digits or hyphens',
  })
  name: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: APP_UDP_PORT_MIN })
  @IsInt()
  @Min(APP_UDP_PORT_MIN)
  @Max(APP_UDP_PORT_MAX)
  port: number;
}

export class CreateApplicationDto {
  @ApiProperty({ example: 'my-nextjs-app', description: 'Human-readable name' })
  @IsString()
  @MaxLength(255)
  name: string;

  @ApiPropertyOptional({
    description:
      'Explicit slug. When set, used verbatim instead of a randomly-suffixed one — lets composed components have deterministic, FQDN-predictable names (and makes re-processing idempotent). Caller guarantees uniqueness.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(63)
  @Matches(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, {
    message:
      'slug must be lowercase letters, digits and dashes, starting and ending with a letter or digit',
  })
  @Matches(/^(?!kopia-)/, {
    message:
      'slug cannot start with "kopia-": the platform names its own objects that way',
  })
  slug?: string;

  @ApiPropertyOptional({
    description:
      "Project the application belongs to, and therefore the namespace it runs in. Omitted: the creator's personal project. It cannot be changed after creation.",
  })
  @IsOptional()
  @IsUUID()
  projectId?: string;

  @ApiPropertyOptional({ description: 'Optional description' })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ enum: ApplicationCategory, example: ApplicationCategory.USER })
  @IsEnum(ApplicationCategory)
  category: ApplicationCategory;

  @ApiPropertyOptional({
    enum: ApplicationKind,
    example: ApplicationKind.APPLICATION,
    description:
      'Macro-category for top-level menu placement. Defaults to APPLICATION when omitted.',
  })
  @IsOptional()
  @IsEnum(ApplicationKind)
  kind?: ApplicationKind;

  @ApiProperty({
    enum: ApplicationSourceType,
    example: ApplicationSourceType.DOCKER_IMAGE,
  })
  @IsEnum(ApplicationSourceType)
  sourceType: ApplicationSourceType;

  @ApiProperty({
    description:
      'Polymorphic source configuration based on sourceType. docker_image takes public images; a registryAuth credential is refused.',
    example: {
      type: 'docker_image',
      imageRef: 'nginx:1.25',
      pullPolicy: 'IfNotPresent',
    },
  })
  @IsObject()
  sourceConfig: Record<string, any>;

  @ApiPropertyOptional({
    type: [EnvVarDto],
    description: 'Environment variables',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => EnvVarDto)
  env?: EnvVarDto[];

  @ApiPropertyOptional({
    type: ApplicationResourcesDto,
    description: 'CPU and memory limits',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ApplicationResourcesDto)
  resources?: ApplicationResourcesDto;

  @ApiPropertyOptional({
    type: ApplicationScalingDto,
    description: 'Autoscaling configuration',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ApplicationScalingDto)
  scaling?: ApplicationScalingDto;

  @ApiPropertyOptional({ example: 1, description: 'Number of replicas' })
  @IsOptional()
  @IsInt()
  @Min(0)
  replicas?: number;

  @ApiPropertyOptional({ example: 3000, description: 'Main container port' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  port?: number;

  @ApiPropertyOptional({
    enum: ['http', 'tcp'],
    description: 'Wire protocol of the main port (gates Prometheus scraping)',
  })
  @IsOptional()
  @IsIn(['http', 'tcp'])
  portProtocol?: 'http' | 'tcp';

  @ApiPropertyOptional({
    type: () => [AppServicePortDto],
    description:
      'Internal TCP ports beyond the main one, reachable on the same in-cluster address under their own names. Never public. Fixed at creation.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => AppServicePortDto)
  extraPorts?: AppServicePortDto[];

  @ApiPropertyOptional({
    type: () => [AppUdpPortDto],
    description: `Public UDP ports, ${APP_UDP_PORT_MIN}-${APP_UDP_PORT_MAX}, published on the node the app runs on. An app never opens them: each is reachable only once the cluster firewall has an inbound UDP rule for it. Fixed at creation.`,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => AppUdpPortDto)
  udpPorts?: AppUdpPortDto[];

  @ApiPropertyOptional({
    description:
      'Files mounted into the pod from the app Secret (path+content).',
  })
  @IsOptional()
  @IsArray()
  configFiles?: Array<{ path: string; content: string }>;

  @ApiPropertyOptional({
    description:
      'Containers that ride with the application without being it, and the ' +
      'pod volumes they need. Set by the catalog at install; not user input.',
  })
  @IsOptional()
  @IsObject()
  companions?: CompanionsSpec;

  @ApiPropertyOptional({
    description:
      'Labels of your own. The ones Flui writes are ignored here and kept as they are.',
  })
  @IsOptional()
  @IsObject()
  labels?: Record<string, string>;

  @ApiPropertyOptional({
    description:
      'Metadata of your own. What links the application to its install is ignored here and kept as it is.',
  })
  @IsOptional()
  @IsObject()
  metadata?: Record<string, string>;

  @ApiPropertyOptional({
    enum: ['nano', 'small', 'medium', 'large', 'xlarge'],
    example: 'medium',
    description:
      'Named resource profile for CPU/RAM allocation. ' +
      'Ignored if "resources" is also specified (raw values take priority). ' +
      'If neither is provided, defaults to "small".',
  })
  @IsOptional()
  @IsEnum(['nano', 'small', 'medium', 'large', 'xlarge'])
  resourceProfile?: 'nano' | 'small' | 'medium' | 'large' | 'xlarge';

  @ApiPropertyOptional({
    description:
      'Readiness probe configuration. If not provided, no probe is injected into the Deployment.',
    example: { type: 'http', httpPath: '/', httpPort: 80 },
  })
  @IsOptional()
  @IsObject()
  healthProbe?: ApplicationHealthProbe;

  @ApiPropertyOptional({
    description:
      'Optional persistent volumes. Each entry produces a PVC and is mounted at mountPath inside the container.',
    isArray: true,
  })
  @IsOptional()
  @IsArray()
  volumes?: ApplicationVolume[];

  @ApiPropertyOptional({
    enum: ['Deployment', 'StatefulSet', 'DaemonSet'],
    description: 'Kubernetes workload kind. Defaults to Deployment.',
  })
  @IsOptional()
  @IsEnum(['Deployment', 'StatefulSet', 'DaemonSet'])
  workloadKind?: 'Deployment' | 'StatefulSet' | 'DaemonSet';

  @ApiPropertyOptional({
    enum: ['shared', 'dedicated'],
    description:
      'Storage placement: `shared` (default) for stateless apps using NFS layer; `dedicated` pins the pod to the master node so writes hit the backing Volume directly (required by databases where NFS breaks fsync/locking).',
  })
  @IsOptional()
  @IsEnum(['shared', 'dedicated'])
  persistenceScope?: 'shared' | 'dedicated';

  @ApiPropertyOptional({
    description:
      'Target k8s node name when `persistenceScope=dedicated`. If omitted, the app is auto-pinned at deploy time to the worker with the most free capacity. When set, the named node becomes "locked" (no drain, no scale-down) for as long as it hosts the app.',
  })
  @IsOptional()
  @IsString()
  dedicatedNodeName?: string;

  @ApiPropertyOptional({
    description:
      'When `persistenceScope=dedicated`, allow the app to schedule on the master (control-plane) node instead of a worker. Defaults to false — dedicated apps are confined to workers, and a deploy fails loudly if no worker exists.',
  })
  @IsOptional()
  @IsBoolean()
  allowMasterPlacement?: boolean;

  @ApiPropertyOptional({
    description:
      'Override the container start command. Used to wrap/compose env vars before exec (e.g. catalog clients that need DATABASE_URL composed from PGHOST/PGUSER/PGPASSWORD at runtime).',
  })
  @IsOptional()
  @IsString()
  startCommand?: string;

  @ApiPropertyOptional({
    description:
      'Exec-form entrypoint override (full argv, run without a shell). Takes precedence over startCommand. Required for distroless images with no /bin/sh (e.g. Garage), where the shell-wrapped startCommand would fail.',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  command?: string[];

  @ApiPropertyOptional({
    description:
      'Pod/container security settings (fsGroup, runAsUser/runAsGroup, runAsNonRoot, hardened). Emitted into the workload only for the fields that are set. Used so non-root images can write a persistent volume (fsGroup).',
  })
  @IsOptional()
  @IsObject()
  securityContext?: ApplicationSecurityContext;

  @ApiPropertyOptional({
    example: true,
    description:
      'If true, automatically trigger a deploy immediately after creation. ' +
      'The response will include an operation object for tracking progress.',
  })
  @IsOptional()
  @IsBoolean()
  autoDeploy?: boolean;

  @ApiPropertyOptional({
    default: false,
    description:
      'Continuous auto-deploy policy (git_build apps). When true, a successful ' +
      'CI build on a new commit automatically rolls out the new image. When ' +
      'false (default) the image is only recorded and a deploy must be ' +
      'triggered manually. Does not affect the very first deploy. Distinct from ' +
      'autoDeploy, which is a one-shot deploy right after creation.',
  })
  @IsOptional()
  @IsBoolean()
  deployOnPush?: boolean;

  @ApiPropertyOptional({
    enum: ApplicationExposure,
    default: ApplicationExposure.PUBLIC,
    description:
      'How the app is reached. "public" (default) creates Ingress + Certificate + DNS on a public hostname. "internal" skips all public exposure: only Deployment + Service ClusterIP are created, and the app is reachable only from the Flui dashboard through the ForwardAuth proxy.',
  })
  @IsOptional()
  @IsEnum(ApplicationExposure)
  exposure?: ApplicationExposure;

  @ApiPropertyOptional({
    description:
      'ID of a completed standalone build to create the application from. ' +
      'When provided, the app is created atomically and a deploy is triggered immediately. ' +
      'The build must be COMPLETED and not yet linked to any application.',
  })
  @IsOptional()
  @IsUUID()
  buildId?: string;
}
