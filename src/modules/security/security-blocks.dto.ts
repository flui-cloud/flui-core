import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Sensitivity } from '../mask/decorators/sensitivity.decorator';

export const STATES = ['ok', 'attention', 'act', 'not-set-up'];

export class ExposureItemDto {
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    description: 'The workload, named as its Deployment or catalog install.',
  })
  component: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: ['platform', 'system', 'catalog', 'customer'] })
  group: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'The image as the workload asked for it, without its digest.',
  })
  image: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'Tag, or the short digest of an image pinned by digest only.',
  })
  running: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ type: [String], description: 'Clusters that run this build.' })
  clusters: string[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Vulnerabilities listed by CISA as exploited in the wild, leaving out those Flui declared the image not affected by.',
  })
  exploited: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  critical: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'Critical vulnerabilities a published version fixes.',
  })
  criticalWithFix: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: ['platform-update', 'flui', 'upstream', 'none'],
    description:
      'platform-update: a Flui release ships a fixed image, its own rebuild included. flui: Flui builds this image and a fix exists. upstream: a fix exists, no fixed image yet. none: no fix published.',
  })
  fix: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({ nullable: true, type: String, example: '0.16.0' })
  fixVersion: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'True when a fix exists and it is Flui’s or the installation’s to apply. A third-party image waiting for a fixed build upstream is not open.',
  })
  open: boolean;
}

export class ExposureUpdateDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: '0.16.0' })
  version: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'Running images the release replaces with a fixed one.',
  })
  fixes: number;
}

export class ExposureBlockDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: STATES })
  state: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  reason: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({ nullable: true, type: String, format: 'date-time' })
  findingsAt: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  exploited: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  exploitedImages: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'Critical vulnerabilities with a fix in the open images.',
  })
  criticalWithFix: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({ nullable: true, type: ExposureUpdateDto })
  update: ExposureUpdateDto | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Platform, system and catalog images the findings do not cover: unknown, not clean.',
  })
  notAssessed: number;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ type: [String] })
  unreachableClusters: string[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: [ExposureItemDto],
    description:
      'Images with an exploited or critical vulnerability, the ones a person can fix first.',
  })
  items: ExposureItemDto[];
}

export class NodeHygieneDto {
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty()
  cluster: string;

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiProperty()
  node: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    nullable: true,
    type: Boolean,
    description: 'null while the node has not reported.',
  })
  securityUpdates: boolean | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({ nullable: true, type: Boolean })
  rebootRequired: boolean | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    nullable: true,
    type: String,
    format: 'date-time',
    description: 'When the node began waiting for a reboot, as it reports it.',
  })
  rebootPendingSince: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    nullable: true,
    type: String,
    format: 'date-time',
    description:
      'The maintenance window that takes a pending reboot; null when the cluster has none.',
  })
  rebootAt: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'A pending reboot no window will take, or one waiting more than 7 days.',
  })
  rebootOverdue: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    nullable: true,
    type: String,
    example: 'v1.35.10+k3s1',
  })
  k3s: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  k3sBehind: boolean;
}

export class NodesBlockDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: STATES })
  state: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  reason: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 'v1.35.10+k3s1' })
  releaseK3s: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    nullable: true,
    type: String,
    format: 'date-time',
    description: 'When the SSH certificate authority in use was created.',
  })
  sshCaSince: string | null;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ type: [String] })
  unreachableClusters: string[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [NodeHygieneDto] })
  items: NodeHygieneDto[];
}
