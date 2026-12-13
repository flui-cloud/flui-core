import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class SandboxSpaceAmountDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    type: String,
    example: '250m',
    description: 'In use now, as the cluster counts it; null when unknown.',
  })
  used: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: '2', description: 'What the space may hold.' })
  hard: string;
}

export class SandboxSpaceQuotaDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: SandboxSpaceAmountDto,
    description:
      'CPU the applications may use at most, against the ceiling of the space.',
  })
  cpu: SandboxSpaceAmountDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: SandboxSpaceAmountDto,
    description:
      'Memory the applications may use at most, against the ceiling of the space.',
  })
  memory: SandboxSpaceAmountDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: SandboxSpaceAmountDto,
    description: 'Disk claimed by volumes.',
  })
  storage: SandboxSpaceAmountDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: SandboxSpaceAmountDto, description: 'Running copies.' })
  pods: SandboxSpaceAmountDto;
}

export class SandboxSpaceApplicationDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  id: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  name: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  slug: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 'running' })
  status: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 1 })
  replicas: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String, example: '100m' })
  cpuRequest: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String, example: '128Mi' })
  memoryRequest: string | null;
}

/**
 * A signed-in guest's own share of the demo: what they may use, what they use,
 * and where it runs, named by provider and region only. Nothing of the cluster
 * beyond that: its machines and load belong to the installation and to the
 * other guests on it.
 */
export class SandboxSpaceDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'False until the first deploy takes a space.',
  })
  hasArea: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    type: String,
    description:
      'The id the cluster routes of the space take; nothing else of the cluster is told.',
  })
  clusterId: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String, example: 'hetzner' })
  provider: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String, example: 'nbg1' })
  region: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: SandboxSpaceQuotaDto })
  quota: SandboxSpaceQuotaDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [SandboxSpaceApplicationDto] })
  applications: SandboxSpaceApplicationDto[];
}

export class SandboxVulnerabilityCountsDto {
  @Sensitivity(Sensitivity.PUBLIC) @ApiProperty() critical: number;
  @Sensitivity(Sensitivity.PUBLIC) @ApiProperty() high: number;
  @Sensitivity(Sensitivity.PUBLIC) @ApiProperty() medium: number;
  @Sensitivity(Sensitivity.PUBLIC) @ApiProperty() low: number;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'Listed by CISA as exploited in the wild.' })
  kev: number;
}

export class SandboxImageVulnerabilitiesDto {
  @Sensitivity(Sensitivity.PUBLIC) @ApiProperty() component: string;
  @Sensitivity(Sensitivity.PUBLIC) @ApiProperty() image: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'False when the feed has never seen this build, as for an image built from your own source: nothing is known, which is not the same as nothing wrong.',
  })
  assessed: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: SandboxVulnerabilityCountsDto })
  counts: SandboxVulnerabilityCountsDto & { fixable: number };
}

export class SandboxSpaceVulnerabilitiesDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String })
  feedGeneratedAt: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: SandboxVulnerabilityCountsDto })
  summary: SandboxVulnerabilityCountsDto & { notAssessed: number };

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [SandboxImageVulnerabilitiesDto] })
  images: SandboxImageVulnerabilitiesDto[];
}

export class SandboxEstimateNeedsDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'Whole cores: Flui itself plus your applications.',
  })
  cores: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'Whole gigabytes of memory, the same way.' })
  memoryGb: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'What your applications ask for today.' })
  apps: { cores: number; memoryGb: number };

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'What Flui itself needs on its first server.' })
  flui: { cores: number; memoryGb: number };
}

export class SandboxEstimateOptionDto {
  @Sensitivity(Sensitivity.PUBLIC) @ApiProperty() provider: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'False when this installation cannot read that provider\u2019s prices.',
  })
  priced: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    enum: ['catalogue', 'list'],
    description:
      'catalogue: read from the provider now. list: the price list Flui keeps for a provider whose catalogue it does not read.',
  })
  source: 'catalogue' | 'list' | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'The provider\u2019s own price page.',
  })
  pricingUrl: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String })
  serverType: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: Number })
  cores: number | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: Number })
  memoryGb: number | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: Number })
  diskGb: number | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String })
  location: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    type: Number,
    description: 'List price per month, excluding VAT, in euros.',
  })
  monthlyNet: number | null;
}

export class SandboxSpaceEstimateDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: SandboxEstimateNeedsDto })
  needs: SandboxEstimateNeedsDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [SandboxEstimateOptionDto] })
  options: SandboxEstimateOptionDto[];
}
