import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import {
  DEFAULT_INSTANCE_HOURS,
  DEFAULT_INSTANCE_LIMITS,
  InstanceLimits,
  LIMIT_RANGE,
} from '../core/instance-limits.core';

const DISK_NOTE =
  'The size of a volume is what is asked for, not what can be written. With this on, an instance is only made on a cluster where Flui can stop its volumes at `storageMi`, and refused elsewhere.';

const SLEEP_NOTE =
  'Hours without a visit to its addresses before an instance falls asleep by itself: its applications stop and its data stays, until somebody visits it or asks for it. Null: never.';

const OPEN_NOTE =
  'Whether an instance may be asked for with addresses anybody can open, without a sign-in. Off unless an administrator turns it on, and a project can only turn it off: true on a project has no effect while it is off for the installation. Never for one with data or keys of the original, nor for a pull request of another repository.';

/** What a project may set. A limit left out follows the installation. */
export class ProjectInstanceLimitsDto {
  @ApiPropertyOptional({ description: 'Temporary instances of one stack.' })
  @IsOptional()
  @IsInt()
  @Min(LIMIT_RANGE.perStack[0])
  @Max(LIMIT_RANGE.perStack[1])
  perStack?: number;

  @ApiPropertyOptional({ description: 'Temporary instances of one project.' })
  @IsOptional()
  @IsInt()
  @Min(LIMIT_RANGE.perProject[0])
  @Max(LIMIT_RANGE.perProject[1])
  perProject?: number;

  @ApiPropertyOptional({
    description:
      'The most CPU all the containers of one instance may use together, in thousandths of a core.',
  })
  @IsOptional()
  @IsInt()
  @Min(LIMIT_RANGE.cpuMillicores[0])
  @Max(LIMIT_RANGE.cpuMillicores[1])
  cpuMillicores?: number;

  @ApiPropertyOptional({
    description: 'The most memory they may use together, in MiB.',
  })
  @IsOptional()
  @IsInt()
  @Min(LIMIT_RANGE.memoryMi[0])
  @Max(LIMIT_RANGE.memoryMi[1])
  memoryMi?: number;

  @ApiPropertyOptional({
    description:
      'The sizes the volumes of one instance ask for, together, in MiB.',
  })
  @IsOptional()
  @IsInt()
  @Min(LIMIT_RANGE.storageMi[0])
  @Max(LIMIT_RANGE.storageMi[1])
  storageMi?: number;

  @ApiPropertyOptional({
    description: 'How long an instance may live, extensions included.',
  })
  @IsOptional()
  @IsInt()
  @Min(LIMIT_RANGE.maxHours[0])
  @Max(LIMIT_RANGE.maxHours[1])
  maxHours?: number;

  @ApiPropertyOptional({ description: DISK_NOTE })
  @IsOptional()
  @IsBoolean()
  diskMustHold?: boolean;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description: SLEEP_NOTE,
  })
  @IsOptional()
  @IsInt()
  @Min(LIMIT_RANGE.sleepAfterHours[0])
  @Max(LIMIT_RANGE.sleepAfterHours[1])
  sleepAfterHours?: number | null;

  @ApiPropertyOptional({ description: OPEN_NOTE })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  openAddresses?: boolean;
}

/** All the limits an owner sets. One left out goes back to its default. */
export class SetInstanceLimitsDto extends ProjectInstanceLimitsDto {
  @ApiPropertyOptional({
    description: 'Temporary instances in this installation.',
  })
  @IsOptional()
  @IsInt()
  @Min(LIMIT_RANGE.perInstallation[0])
  @Max(LIMIT_RANGE.perInstallation[1])
  perInstallation?: number;
}

export class InstanceLimitsDto implements InstanceLimits {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  perStack: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  perProject: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  perInstallation: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  cpuMillicores: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  memoryMi: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  storageMi: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  maxHours: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: DISK_NOTE })
  diskMustHold: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: Number, nullable: true, description: SLEEP_NOTE })
  sleepAfterHours: number | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: OPEN_NOTE })
  openAddresses: boolean;
}

export class LimitRangeDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  min: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  max: number;
}

/** What each limit can be set to. `diskMustHold` and `openAddresses` are on or off. */
export class InstanceLimitRangesDto
  implements Record<keyof typeof LIMIT_RANGE, LimitRangeDto>
{
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: LimitRangeDto })
  perStack: LimitRangeDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: LimitRangeDto })
  perProject: LimitRangeDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: LimitRangeDto })
  perInstallation: LimitRangeDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: LimitRangeDto })
  cpuMillicores: LimitRangeDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: LimitRangeDto })
  memoryMi: LimitRangeDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: LimitRangeDto })
  storageMi: LimitRangeDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: LimitRangeDto })
  maxHours: LimitRangeDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: LimitRangeDto })
  sleepAfterHours: LimitRangeDto;
}

/** The limits in force, with what each goes back to and may be set to. */
export class InstanceSettingsDto extends InstanceLimitsDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: InstanceLimitsDto,
    description: 'What a limit left out goes back to.',
  })
  defaults: InstanceLimitsDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: InstanceLimitRangesDto })
  ranges: InstanceLimitRangesDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'How long an instance lives when nobody says, in hours.',
  })
  defaultHours: number;
}

/** Whether a body lets instances be opened by anybody, as an agent is asked about before it is checked. */
export function allowsOpenAddresses(body: unknown): boolean {
  const said = (body as { openAddresses?: unknown } | null | undefined)
    ?.openAddresses;
  return said != null && said !== false;
}

export function instanceSettingsDto(
  limits: InstanceLimits,
): InstanceSettingsDto {
  return {
    ...limits,
    defaults: DEFAULT_INSTANCE_LIMITS,
    ranges: Object.fromEntries(
      Object.entries(LIMIT_RANGE).map(([key, [min, max]]) => [
        key,
        { min, max },
      ]),
    ) as unknown as InstanceLimitRangesDto,
    defaultHours: Math.min(DEFAULT_INSTANCE_HOURS, limits.maxHours),
  };
}
