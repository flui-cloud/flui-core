import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Sensitivity } from '../mask/decorators/sensitivity.decorator';
import { ExposureBlockDto, NodesBlockDto, STATES } from './security-blocks.dto';

export class PermanentGrantDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'The grant, as DELETE /agent/concessions/:id takes it back.',
  })
  id: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    example: 'PUT /infrastructure/clusters/:clusterId/security-updates',
  })
  action: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    description: 'What the agent may do without asking, as it was granted.',
  })
  sentence: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: String, format: 'date-time' })
  since: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({ nullable: true, type: String, format: 'date-time' })
  lastUsedAt: string | null;
}

const DATE_TIME = 'date-time';

export class SignInWithoutCertificateDto {
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty()
  cluster: string;

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiProperty()
  node: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ description: 'The account on the node, as sshd logged it.' })
  user: string;

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiProperty()
  address: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: String, format: DATE_TIME })
  at: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'Its alert is still firing.' })
  open: boolean;
}

export class NewAddressDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'As POST /security/access/addresses/:id/known takes it.',
  })
  id: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty()
  cluster: string;

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiProperty({ description: 'The node of the latest sign-in from it.' })
  node: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ description: 'The account of the latest sign-in from it.' })
  user: string;

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiProperty()
  address: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: String, format: DATE_TIME })
  firstSeenAt: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: String, format: DATE_TIME })
  lastSeenAt: string;
}

export class RepeatedFailuresDto {
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty()
  cluster: string;

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiProperty()
  node: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: String, format: DATE_TIME })
  since: string;
}

export class NodeSignInsDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: [SignInWithoutCertificateDto],
    description: 'Sign-ins without a Flui certificate, the last 7 days.',
  })
  withoutCertificate: SignInWithoutCertificateDto[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: [NewAddressDto],
    description:
      'Public addresses that signed in to a cluster and nobody marked as known, the most recent first.',
  })
  newAddresses: NewAddressDto[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: [RepeatedFailuresDto],
    description: 'Nodes with more than 30 failed sign-ins in 10 minutes now.',
  })
  failedAttempts: RepeatedFailuresDto[];
}

export class AccessBlockDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: STATES })
  state: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  reason: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: [PermanentGrantDto],
    description: 'What your agents are granted permanently, not revoked.',
  })
  grantedPermanently: PermanentGrantDto[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Whether the caller may revoke a grant from here: a person with full access to the access section.',
  })
  canRevoke: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  pendingRequests: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'Temporary grants in force.' })
  temporaryGrants: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: STATES,
    description:
      'What the sign-ins to the nodes say on their own: act while one without a Flui certificate is in its alert window, attention for one in the last 7 days, an address nobody marked as known or failures piling up.',
  })
  sshAlerts: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: NodeSignInsDto })
  signIns: NodeSignInsDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Whether the caller may mark an address as known: a person with full access to the access section.',
  })
  canMarkKnown: boolean;
}

export class MarkedKnownDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  id: string;

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @ApiProperty()
  address: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  known: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({ nullable: true, type: String, format: DATE_TIME })
  knownAt: string | null;
}

export class RuntimeBlockDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: STATES })
  state: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  reason: string;
}

export class BoundaryFindingDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'Application id' })
  id: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 'web' })
  slug: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    type: [String],
    description: 'What to look at. Names only, never a value.',
  })
  problems: string[];
}

export class BoundaryReviewDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: [BoundaryFindingDto],
    description: 'Applications that read a secret that is not theirs.',
  })
  foreignSecrets: BoundaryFindingDto[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: [BoundaryFindingDto],
    description: 'Applications with a label only Flui should write.',
  })
  reservedLabels: BoundaryFindingDto[];
}

export class SecurityOverviewDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: STATES,
    description:
      'The worst state among the blocks the caller sees that are set up.',
  })
  state: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: String, format: DATE_TIME })
  checkedAt: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: '0.16.0-rc.5' })
  release: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({ description: 'With the infrastructure section only.' })
  clusters?: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({ description: 'With the infrastructure section only.' })
  nodes?: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    type: ExposureBlockDto,
    description: 'With the infrastructure section only.',
  })
  exposure?: ExposureBlockDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    type: NodesBlockDto,
    description: 'With the infrastructure section only.',
  })
  nodeHygiene?: NodesBlockDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    type: RuntimeBlockDto,
    description: 'With the infrastructure section only.',
  })
  runtime?: RuntimeBlockDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    type: AccessBlockDto,
    description: 'With the access section only.',
  })
  access?: AccessBlockDto;
}
