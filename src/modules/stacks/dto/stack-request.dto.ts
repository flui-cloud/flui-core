import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import {
  COMPONENT_NAME,
  COMPONENT_NAME_MAX,
} from '../core/stack-components.core';
import { SharedDependencyOnCopy } from '../entities/stack.entity';

/** A host or a URL, with no user, password, query or fragment to carry a secret in. */
export const PLAIN_ADDRESS =
  /^([a-z][a-z0-9+.-]{0,30}:\/\/)?[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:\d{1,5})?(\/[\w./~-]*)?$/i;

/** Mask mode answers with a made-up host or an address reserved for examples; stored back, the real one is lost. */
export const NOT_MASKED =
  /^(?!.*(\.mask\.invalid(?![\w-])|\b203\.0\.113\.\d|\b2001:db8:))/i;

const NAME_MESSAGE =
  'Use lowercase letters, numbers and dashes, starting and ending with a letter or number.';

export const trimmed = Transform(({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value,
);

export class StackComponentRequestDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'An application of the project. One that was installed from the catalog with others brings the whole install.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsUUID()
  applicationId: string;

  @ApiPropertyOptional({
    description:
      'What the component is called inside the stack, once per stack. Left out, it keeps the name it has or takes the application’s.',
    example: 'api',
    maxLength: COMPONENT_NAME_MAX,
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsString()
  @MaxLength(COMPONENT_NAME_MAX)
  @Matches(COMPONENT_NAME, { message: NAME_MESSAGE })
  name?: string;
}

export class StackSharedDependencyRequestDto {
  @ApiProperty({
    description: 'What the stack calls it, different from every component.',
    example: 'mail',
    maxLength: COMPONENT_NAME_MAX,
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsString()
  @MaxLength(COMPONENT_NAME_MAX)
  @Matches(COMPONENT_NAME, { message: NAME_MESSAGE })
  name: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'The application it is, in any project or cluster. Give this or `address`.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsUUID()
  applicationId?: string;

  @ApiPropertyOptional({
    description:
      'Its host or URL, when it is not an application here. Never with a user, a password or a query.',
    example: 'https://api.example.com',
  })
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(NOT_MASKED, {
    message:
      'This address is a stand-in shown while details are hidden. Show them again before changing it.',
  })
  @Matches(PLAIN_ADDRESS, {
    message:
      'Give a host or a URL without a user, a password, a query or a fragment.',
  })
  address?: string;

  @ApiPropertyOptional({
    enum: SharedDependencyOnCopy,
    enumName: 'SharedDependencyOnCopy',
    default: SharedDependencyOnCopy.SHARE,
    description:
      '`share`: a copy of the stack uses the same one. `ask`: whoever makes the copy says what to use.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsEnum(SharedDependencyOnCopy)
  onCopy?: SharedDependencyOnCopy;
}

export class SetStackComponentsDto {
  @ApiProperty({
    type: [StackComponentRequestDto],
    description:
      'Every component the stack has from now on. What is left out leaves the stack and keeps running.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => StackComponentRequestDto)
  components: StackComponentRequestDto[];

  @ApiPropertyOptional({
    type: [StackSharedDependencyRequestDto],
    description:
      'What the stack uses and does not own: never copied, moved or removed with it. Left out, the list stays as it is.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => StackSharedDependencyRequestDto)
  sharedDependencies?: StackSharedDependencyRequestDto[];
}

export class CreateStackDto extends SetStackComponentsDto {
  @ApiProperty({ example: 'Shop', minLength: 1, maxLength: 100 })
  @Sensitivity(Sensitivity.PUBLIC)
  @trimmed
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name: string;
}

export class UpdateStackDto {
  @ApiProperty({ example: 'Shop', minLength: 1, maxLength: 100 })
  @Sensitivity(Sensitivity.PUBLIC)
  @trimmed
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name: string;
}

export class StackSuggestionsQueryDto {
  @ApiProperty({
    format: 'uuid',
    description: 'The application to start from.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsUUID()
  applicationId: string;
}
