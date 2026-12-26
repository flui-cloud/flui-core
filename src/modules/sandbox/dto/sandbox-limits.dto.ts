import { ApiProperty } from '@nestjs/swagger';

export class SandboxAllowedDto {
  @ApiProperty({ example: ['GET /applications/:id/**'] })
  routes: string[];

  @ApiProperty({ example: 'Operate your own application.' })
  why: string;

  @ApiProperty({
    example: 'full',
    enum: ['full', 'read-only', 'stand-in', 'closed'],
  })
  level: string;

  @ApiProperty({
    example: false,
    description:
      'Whether a visitor may make these writes too. The demo refuses any other write as read-only; what a visitor may read is in `visitorReads`.',
  })
  visitor: boolean;
}

/**
 * One part of the product and how much of it a guest gets. The interface reads
 * this to caption a section; it is never the text of an error.
 */
const SANDBOX_LEVELS = [
  'full',
  'read-only',
  'stand-in',
  'not-in-trial',
  'closed',
];

export class SandboxAreaDto {
  @ApiProperty({ example: 'cluster' })
  key: string;

  @ApiProperty({ example: 'The cluster you are on' })
  area: string;

  @ApiProperty({
    example: 'read-only',
    enum: SANDBOX_LEVELS,
    description: 'What a visitor without an account gets.',
  })
  level: string;

  @ApiProperty({ example: 'It is shared with every other guest on it.' })
  why: string;

  @ApiProperty({
    required: false,
    example: 'not-in-trial',
    enum: SANDBOX_LEVELS,
    description:
      'What a signed-in guest gets, when it is not the visitor\u2019s.',
  })
  guestLevel?: string;

  @ApiProperty({
    required: false,
    description: 'Why, in the guest\u2019s terms, when it differs from `why`.',
  })
  guestWhy?: string;
}

export class SandboxQuotaDto {
  @ApiProperty({ example: '2 cores' }) cpu: string;
  @ApiProperty({ example: '3Gi' }) memory: string;
  @ApiProperty({ example: '5Gi' }) storage: string;
  @ApiProperty({ example: 12 }) pods: number;
}

export class SandboxLimitsDto {
  @ApiProperty({ type: [SandboxAllowedDto] })
  allowed: SandboxAllowedDto[];

  @ApiProperty({
    type: [String],
    example: ['/infrastructure/clusters'],
    description:
      'Every read a visitor may make. Any other is refused: a visitor is shown example data only.',
  })
  visitorReads: string[];

  @ApiProperty({ type: [SandboxAreaDto] })
  areas: SandboxAreaDto[];

  @ApiProperty({ type: SandboxQuotaDto })
  quota: SandboxQuotaDto;
}
