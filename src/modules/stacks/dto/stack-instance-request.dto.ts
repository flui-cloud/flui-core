import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDate,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import {
  InstanceNetworkDto,
  NETWORK_ASKED,
  SIGN_IN_ASKED,
} from './instance-settings.dto';
import {
  CopyChoicesDto,
  CopyVersionRequestDto,
} from './stack-copy-request.dto';

export const DATA_CHECKED =
  'For an instance that stopped: a person looked at its data after a release that may have left it half changed, and says it is good. One that needs a check does not go on without it. An agent asks every time before sending it.';

export class PlanStackInstanceDto extends CopyChoicesDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'The cluster it runs on. The one of the stack when left out.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsUUID()
  clusterId?: string;

  @ApiPropertyOptional({
    type: Date,
    description:
      'When it goes away by itself. When left out, after the hours its stack says, else three days from now, or sooner if the limits say so.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @Type(() => Date)
  @IsDate()
  expiresAt?: Date;

  @ApiPropertyOptional({
    maxLength: 255,
    description:
      'A key of your own, such as the id of a CI job. Asked again with the same one, you get the same instance back, for as long as it is not being removed.',
    example: 'checkout-42',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  originKey?: string;

  @ApiPropertyOptional({ type: InstanceNetworkDto, description: NETWORK_ASKED })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @ValidateNested()
  @Type(() => InstanceNetworkDto)
  network?: InstanceNetworkDto;

  @ApiPropertyOptional({ description: SIGN_IN_ASKED })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  signIn?: boolean;
}

const VIA = ['dashboard', 'cli', 'api'] as const;

export class CreateStackInstanceDto extends PlanStackInstanceDto {
  @ApiPropertyOptional({
    enum: VIA,
    description: 'Where it is asked from, to be shown next to it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsIn(VIA)
  via?: (typeof VIA)[number];
}

export class RetryStackInstanceDto {
  @ApiPropertyOptional({ description: DATA_CHECKED })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  dataChecked?: boolean;
}

/** One change at a time, so none is ever left half made. */
export class UpdateStackInstanceDto extends RetryStackInstanceDto {
  @ApiPropertyOptional({
    type: [CopyVersionRequestDto],
    description:
      'Components to bring to another version. The others keep the one they have. Not together with `expiresAt`.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CopyVersionRequestDto)
  versions?: CopyVersionRequestDto[];

  @ApiPropertyOptional({
    description:
      'Save everything on its volumes, databases and files, before anything of the new versions touches it, so `data/restore` can put all of it back. It is stopped meanwhile, starting any of it answers 409 `STACK_INSTANCE_BUSY` until that is over, and nothing is stopped when there is no room for the copy. Only with `versions` and only while it is ready. What was saved before is replaced once this is complete. `data.notKept` says what is not saved, and `data.saveMinutes` about how long it is stopped, once that was measured.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  saveData?: boolean;

  @ApiPropertyOptional({
    type: Date,
    description:
      'A new end, within the longest life the limits give it from when it was made. Not together with `versions`.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @Type(() => Date)
  @IsDate()
  expiresAt?: Date;
}

export class ListStackInstancesDto {
  @ApiPropertyOptional({
    enum: ['true', 'false'],
    description: 'With `true`, those already removed are listed too.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsIn(['true', 'false'])
  includeRemoved?: string;
}

/** Whether this body vouches for data only a person can have looked at. */
export function vouchesForData(body: unknown): boolean {
  const said = (body as { dataChecked?: unknown } | null | undefined)
    ?.dataChecked;
  return said != null && said !== false;
}

/** Asked of the person each time an agent says it. */
export const DATA_VOUCHED = {
  asks: vouchesForData,
  consequence:
    'Flui takes it that a person looked at the data of this instance and found it good, and starts on it what was stopped to protect it.',
};
