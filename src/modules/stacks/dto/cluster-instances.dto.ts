import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { StackInstanceState } from '../core/stack-instance-state.core';

export class LostInstanceDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ format: 'uuid' })
  id: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 'Shop (k3x9q2)' })
  name: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: StackInstanceState })
  state: StackInstanceState;
}

export class ClusterDeletionPreviewDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [LostInstanceDto] })
  temporaryInstances: LostInstanceDto[];
}
