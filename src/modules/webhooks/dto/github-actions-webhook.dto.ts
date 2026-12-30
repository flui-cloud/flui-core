import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { IsString, IsIn, IsOptional } from 'class-validator';

export class GitHubActionsWebhookDto {
  @ApiProperty({
    description: 'Flui application UUID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @IsString()
  appId: string;

  @ApiPropertyOptional({
    description: 'Full image reference (only on success)',
    example: 'ghcr.io/user/repo:abc1234',
  })
  @IsOptional()
  @IsString()
  imageRef?: string;

  @ApiProperty({
    description: 'Git commit SHA that triggered this build',
    example: 'abc1234567890',
  })
  @IsString()
  commitSha: string;

  @ApiProperty({ description: 'Branch name', example: 'main' })
  @IsString()
  branch: string;

  @ApiProperty({ description: 'Build outcome', enum: ['success', 'failed'] })
  @IsIn(['success', 'failed'])
  status: 'success' | 'failed';

  @ApiPropertyOptional({
    description:
      'GitHub run of this build. Absent from workflows generated before it was sent.',
    example: '17483920112',
  })
  @IsOptional()
  @IsString()
  @Sensitivity(Sensitivity.PUBLIC)
  runId?: string;

  @ApiPropertyOptional({
    description: 'What the run was started from',
    example: 'branch',
  })
  @IsOptional()
  @IsString()
  @Sensitivity(Sensitivity.PUBLIC)
  refType?: string;

  @ApiPropertyOptional({
    description: 'Digest of the image that was pushed',
    example:
      'sha256:2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae',
  })
  @IsOptional()
  @IsString()
  @Sensitivity(Sensitivity.PUBLIC)
  imageDigest?: string;
}
