import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsUUID, Matches } from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class PreviewBuildReportDto {
  @ApiProperty({
    description: 'Flui application UUID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @IsUUID()
  appId: string;

  @ApiProperty({
    description: 'What started the run',
    enum: ['pull_request', 'workflow_dispatch'],
  })
  @IsIn(['pull_request', 'workflow_dispatch'])
  @Sensitivity(Sensitivity.PUBLIC)
  event: string;

  @ApiProperty({
    description: 'Number of the pull request, empty when built for none',
    example: '12',
  })
  @Matches(/^\d{0,9}$/)
  @Sensitivity(Sensitivity.PUBLIC)
  pullRequest: string;

  @ApiProperty({ description: 'The full commit that was built' })
  @Matches(/^[0-9a-f]{40}$/)
  commitSha: string;

  @ApiProperty({
    description: 'GitHub run of this build',
    example: '17483920112',
  })
  @Matches(/^\d{1,20}$/)
  @Sensitivity(Sensitivity.PUBLIC)
  runId: string;

  @ApiProperty({ description: 'Build outcome', enum: ['success', 'failed'] })
  @IsIn(['success', 'failed'])
  status: 'success' | 'failed';

  @ApiProperty({
    description: 'Digest of the image that was pushed, empty when none was',
  })
  @Matches(/^(sha256:[0-9a-f]{64})?$/)
  @Sensitivity(Sensitivity.PUBLIC)
  imageDigest: string;
}
