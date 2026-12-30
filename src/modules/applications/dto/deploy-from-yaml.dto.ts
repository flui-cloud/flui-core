import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  IsUUID,
  IsOptional,
  IsBoolean,
  IsIn,
  IsFQDN,
  ValidateNested,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';

export class DeployDomainOverrideDto {
  @ApiPropertyOptional({
    description: 'Auto-create the AppEndpoint after deploy.',
  })
  @IsOptional()
  @IsBoolean()
  auto?: boolean;

  @ApiPropertyOptional({ description: 'Provision a TLS certificate.' })
  @IsOptional()
  @IsBoolean()
  tls?: boolean;

  @ApiPropertyOptional({
    description: 'Explicit FQDN to expose on. Taken verbatim.',
    example: 'staging.example.com',
  })
  @IsOptional()
  @IsFQDN()
  fqdn?: string;

  @ApiPropertyOptional({ enum: ['ip', 'domain'] })
  @IsOptional()
  @IsIn(['ip', 'domain'])
  hostnameMode?: 'ip' | 'domain';

  @ApiPropertyOptional({ enum: ['http-01', 'dns-01'] })
  @IsOptional()
  @IsIn(['http-01', 'dns-01'])
  certChallenge?: 'http-01' | 'dns-01';

  @ApiPropertyOptional({ enum: ['lets-encrypt', 'lets-encrypt-staging'] })
  @IsOptional()
  @IsIn(['lets-encrypt', 'lets-encrypt-staging'])
  certificateProvider?: 'lets-encrypt' | 'lets-encrypt-staging';
}

export class DeployOverridesDto {
  @ApiPropertyOptional({
    description:
      'Release name, overriding metadata.name. Part of the app identity ' +
      '(cluster, repository, branch, name), so the same repo and branch can be ' +
      'installed more than once. Not remembered between deploys — pass it every ' +
      'time you target that install. When several applications share the name ' +
      'in one project, give the slug of the one to update.',
    example: 'my-app-staging',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  name?: string;

  @ApiPropertyOptional({ enum: ['public', 'internal'] })
  @IsOptional()
  @IsIn(['public', 'internal'])
  exposure?: 'public' | 'internal';

  @ApiPropertyOptional({
    description: 'Endpoint overrides (FQDN, TLS, ACME challenge, issuer).',
    type: DeployDomainOverrideDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => DeployDomainOverrideDto)
  domain?: DeployDomainOverrideDto;
}

export class DeployFromYamlDto {
  @ApiProperty({ description: 'Raw flui.yaml content (kind: Application)' })
  @IsString()
  @IsNotEmpty()
  yaml: string;

  @ApiPropertyOptional({
    description:
      "Project a new application is created in, and therefore its namespace. The same repository, branch and name in two projects are two applications. Omitted: the application that already exists is updated in its project, and a new one goes to the caller's personal project; when it exists in several projects, naming one is required.",
  })
  @IsOptional()
  @IsUUID()
  projectId?: string;

  @ApiProperty({ description: 'Target cluster UUID' })
  @IsUUID()
  clusterId: string;

  @ApiProperty({
    description:
      'GitHub repository full name (owner/repo). Required to deploy; optional with validateOnly, ' +
      'where omitting it leaves the repository checks unanswered instead of failing them.',
    example: 'acme/my-astro-app',
    required: false,
  })
  // Required to deploy, optional to validate — and the pipe has to know, because it runs before the
  // controller does. Both surfaces already told callers this was allowed: `app_manifest_validate`
  // says "omit it and the repository check is left unanswered rather than failed", and
  // `app_deploy_from_yaml` says "set validateOnly: true to check the manifest without deploying or
  // needing a repo". Neither was true: the unconditional `@IsNotEmpty` refused the request with a
  // 400 before anything read `validateOnly`.
  @ValidateIf((dto: DeployFromYamlDto) => dto.validateOnly !== true)
  @IsString()
  @IsNotEmpty()
  repoFullName: string;

  @ApiPropertyOptional({
    description: 'Git branch to deploy from',
    default: 'main',
  })
  @IsOptional()
  @IsString()
  branch?: string;

  @ApiPropertyOptional({
    description: 'Environment variable overrides (KEY=value map)',
    example: { DATABASE_URL: 'postgres://...' },
  })
  @IsOptional()
  envOverrides?: Record<string, string>;

  @ApiPropertyOptional({
    description:
      'Which keys in envOverrides hold a credential — stored as secret: true ' +
      '(encrypted, never rendered into the plain ConfigMap) instead of the ' +
      'plain-text default every other override key gets.',
    example: ['DATABASE_URL'],
    type: [String],
  })
  @IsOptional()
  @IsString({ each: true })
  secretEnvKeys?: string[];

  @ApiPropertyOptional({
    description:
      'Install-time overrides of manifest fields that belong to the installation ' +
      'rather than to the code (release name, exposure, endpoint/domain). ' +
      'Persisted on the application and re-applied on every later manifest deploy, ' +
      'so an install never silently reverts to the manifest value. ' +
      'Combine with a distinct name to deploy the same repo twice on one cluster.',
    type: DeployOverridesDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => DeployOverridesDto)
  overrides?: DeployOverridesDto;

  @ApiPropertyOptional({
    description:
      'Validate manifest without triggering a deploy. Returns the effective ' +
      'manifest (overrides and branch environment applied) in effectiveYaml.',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  validateOnly?: boolean;

  @ApiPropertyOptional({
    description:
      'Skip the GitHub Actions build step and re-deploy the current imageRef. ' +
      'Useful for fast iterations on the manifest config (env, ports, healthcheck, endpoint) ' +
      'without rebuilding the image. ' +
      'If the app was deleted, falls back to GHCR latest-tag lookup for {owner}/{repoName}.',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  skipBuild?: boolean;

  @ApiPropertyOptional({
    description:
      'Explicit image reference to deploy (e.g. ghcr.io/owner/repo:sha). ' +
      'Skips the build pipeline. Takes precedence over skipBuild auto-discovery. ' +
      'Use for rollback to a specific tag, or to deploy a known image when the app was deleted from Flui.',
    example: 'ghcr.io/dawit-io/flui-astro-test:ea9f0cc',
  })
  @IsOptional()
  @IsString()
  imageRef?: string;

  @ApiPropertyOptional({
    description:
      'Let the services this application declares run on the server that runs Flui when they keep their data on one server. Needed when the cluster has no other server. ' +
      'Remembered on the application, so a service added by a later push may run there too. Without it such a deploy is refused with NO_WORKER_FOR_DEDICATED_APP.',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  allowMasterPlacement?: boolean;
}

export class ManifestCheckDto {
  @ApiProperty({ example: 'capacity' })
  id: string;

  @ApiProperty({
    enum: ['pass', 'warn', 'fail', 'unknown'],
    description:
      '`unknown` is not a failure: it says this installation could not answer, ' +
      'which must never be read as the manifest being wrong.',
  })
  status: 'pass' | 'warn' | 'fail' | 'unknown';

  @ApiProperty({ example: 'Room on the cluster' })
  title: string;

  @ApiProperty({
    description:
      'The whole of the answer, in the words the author needs to act on.',
  })
  detail: string;
}

export class DeployFromYamlResponseDto {
  @ApiProperty() applicationId: string;
  @ApiProperty() slug: string;
  @ApiProperty() name: string;
  @ApiProperty() status: string;
  @ApiPropertyOptional() workflowRunUrl?: string;
  @ApiPropertyOptional() workflowUrl?: string;
  @ApiPropertyOptional({
    description: 'Set when skipBuild=true — track via /operations/:id',
  })
  operationId?: string;

  @ApiPropertyOptional({
    description:
      'The manifest actually applied, with the branch environment and the ' +
      'install-time overrides baked in. Returned on validateOnly requests — ' +
      'use it to preview or download what a deploy would produce.',
  })
  effectiveYaml?: string;

  @ApiPropertyOptional({
    type: [ManifestCheckDto],
    description:
      'What only this installation can say — target cluster, connected ' +
      'repository, build credentials, live capacity, what the deploy would do, ' +
      'how the app is reached. Returned on validateOnly requests. A schema-valid ' +
      'manifest can still fail every one of these.',
  })
  checks?: ManifestCheckDto[];

  @ApiPropertyOptional({
    description:
      'True when nothing in `checks` would stop a deploy. An unanswered check ' +
      'never blocks: not being able to look is not a refusal.',
  })
  wouldDeploy?: boolean;

  @ApiPropertyOptional({
    type: [String],
    description:
      'Things worth saying that never block the deploy. Set when the target ' +
      'cluster has an arm server, where an app built from a repository will ' +
      'not run, and when the project named does not hold the application but ' +
      'another project does, so that this deploy creates a separate one. The ' +
      'other project is named only to someone who may read what it holds.',
  })
  warnings?: string[];
}
