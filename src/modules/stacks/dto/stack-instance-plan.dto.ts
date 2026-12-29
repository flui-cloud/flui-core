import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { InstanceLimitsDto } from './instance-limits.dto';
import { PlannedNetworkDto } from './instance-settings.dto';
import { StackCopyPlanDto } from './stack-copy.dto';

export class CopyBlockedDto {
  @ApiProperty({
    description: 'The code the request itself would be refused with.',
    example: 'STACK_INSTANCE_LIMIT',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  code: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  message: string;
}

export class CopyNeedDto {
  @ApiProperty({ description: 'CPU it holds, in thousandths of a core.' })
  @Sensitivity(Sensitivity.PUBLIC)
  cpuMillicores: number;

  @ApiProperty({ description: 'The most memory it may reach, in MiB.' })
  @Sensitivity(Sensitivity.PUBLIC)
  memoryMi: number;

  @ApiProperty({ description: 'The sizes of its volumes together, in MiB.' })
  @Sensitivity(Sensitivity.PUBLIC)
  storageMi: number;
}

export class CountedInstancesDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  stack: number;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  project: number;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  installation: number;
}

/** What asking for a temporary instance now would make. Nothing is made or held by it. */
export class StackInstancePlanDto extends StackCopyPlanDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  clusterId: string;

  @ApiProperty({ type: Date, description: 'When it would go away by itself.' })
  @Sensitivity(Sensitivity.PUBLIC)
  expiresAt: Date;

  @ApiProperty({
    type: InstanceLimitsDto,
    description: 'The limits of this project.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  limits: InstanceLimitsDto;

  @ApiProperty({
    type: CountedInstancesDto,
    description: 'The temporary instances there are now, which count.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  counted: CountedInstancesDto;

  @ApiProperty({ type: CopyNeedDto })
  @Sensitivity(Sensitivity.PUBLIC)
  need: CopyNeedDto;

  @ApiProperty({
    enum: ['now', 'new_server', 'none'],
    nullable: true,
    description:
      '`now`: there is room. `new_server`: it would wait for a server to be added. `none`: there is none. Null when Flui could not tell.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  room: 'now' | 'new_server' | 'none' | null;

  @ApiProperty({
    type: [CopyBlockedDto],
    description:
      'What stands in the way besides the stack itself: limits, room, the cluster, a version that is not built.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  blocked: CopyBlockedDto[];

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'The instance `originKey` already belongs to: asking gives that one back as it is, whatever the limits, and makes nothing.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  existingInstanceId: string | null;

  @ApiProperty({
    type: PlannedNetworkDto,
    description: 'What it could reach. Fixed once it is made.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  network: PlannedNetworkDto;

  @ApiProperty({
    description:
      'False when anybody could open its addresses, without signing in.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  signIn: boolean;

  @ApiProperty({
    type: [String],
    description:
      'What it shares with its stack, and anybody who opened it would use through it. Only when `signIn` is false: say it before asking for one.',
    example: ['"mail" of the original'],
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  usedByAnybody: string[];
}
