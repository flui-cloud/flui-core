import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { BadRequestException } from '@nestjs/common';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import type { CopyAnswer, CopyAnswers } from '../core/copy-remap.core';
import type {
  StackInstanceDependencyChoice,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import { NOT_MASKED, PLAIN_ADDRESS } from './stack-request.dto';

export const VERSION_SOURCES: StackInstanceVersion['from'][] = [
  'branch',
  'tag',
  'commit',
  'pull_request',
  'artifact',
];
const LONGEST_VALUE = 65_536;

export class CopyVersionRequestDto {
  @ApiProperty({
    description: 'The component, by its name in the stack.',
    example: 'api',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  component: string;

  @ApiProperty({
    enum: VERSION_SOURCES,
    description:
      'What `ref` is. Only versions already built can be used: the newest finished build of a branch or tag, the build of a commit, or an image by its digest.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsIn(VERSION_SOURCES)
  from: StackInstanceVersion['from'];

  @ApiProperty({
    description:
      'The branch, tag, commit, pull request number or image digest.',
    example: 'feature/checkout',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  ref: string;
}

export class CopyDependencyChoiceDto {
  @ApiProperty({
    description: 'The shared dependency, by its name in the stack.',
    example: 'mail',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'The application the copy uses for it, on the cluster of the copy. Give this or `address`.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsUUID()
  applicationId?: string;

  @ApiPropertyOptional({
    description:
      'A host or URL, when it is not an application here. Never with a user, a password or a query.',
    example: 'https://api.example.com',
  })
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(NOT_MASKED, {
    message:
      'This address is a stand-in shown while details are hidden. Show them again before using it.',
  })
  @Matches(PLAIN_ADDRESS, {
    message:
      'Give a host or a URL without a user, a password, a query or a fragment.',
  })
  address?: string;
}

const USES: CopyAnswer['use'][] = ['value', 'source', 'nothing'];

export class CopyAnswerDto {
  @ApiProperty({
    description: 'The component, by its name in the stack.',
    example: 'api',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  component: string;

  @ApiProperty({
    description:
      'The variable, or the `field` of an address to confirm that is not in one, as the plan lists it.',
    example: 'STRIPE_KEY',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name: string;

  @ApiProperty({
    enum: USES,
    description:
      '`value`: the copy gets `value`. `source`: the copy may use the same address as the original; refused for passwords and keys. `nothing`: the copy goes without it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsIn(USES)
  use: CopyAnswer['use'];

  @ApiPropertyOptional({
    description: 'Its value in the copy. Kept encrypted and never shown.',
  })
  @Sensitivity(Sensitivity.CREDENTIAL)
  @ValidateIf((answer: CopyAnswerDto) => answer.use === 'value')
  @IsString()
  @MaxLength(LONGEST_VALUE)
  value?: string;
}

/** What may be said of any copy, temporary or permanent. */
export class CopyChoicesDto {
  @ApiPropertyOptional({
    type: [CopyVersionRequestDto],
    description:
      'Components that should run another version. One left out runs what the stack runs now.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CopyVersionRequestDto)
  versions?: CopyVersionRequestDto[];

  @ApiPropertyOptional({
    type: [CopyDependencyChoiceDto],
    description: 'What to use for each shared dependency the stack asks about.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CopyDependencyChoiceDto)
  dependencyChoices?: CopyDependencyChoiceDto[];

  @ApiPropertyOptional({
    type: [CopyAnswerDto],
    description:
      'Answers to what the plan lists under `needed` and `toConfirm`. A value nobody gives is left empty.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => CopyAnswerDto)
  answers?: CopyAnswerDto[];
}

/** What is recorded of them, so nothing else that came along. */
export const dependencyChoicesOf = (
  asked: CopyDependencyChoiceDto[] | undefined,
): StackInstanceDependencyChoice[] | undefined =>
  asked?.map(({ name, applicationId, address }) => ({
    name,
    ...(applicationId ? { applicationId } : {}),
    ...(address ? { address } : {}),
  }));

export function answersOf(asked: CopyAnswerDto[] | undefined): CopyAnswers {
  const byComponent = new Map<string, Map<string, CopyAnswer>>();
  for (const { component, name, use, value } of asked ?? []) {
    const own = byComponent.get(component) ?? new Map<string, CopyAnswer>();
    if (own.has(name)) {
      throw new BadRequestException(
        `${name} of "${component}" is answered twice. Answer it once.`,
      );
    }
    own.set(name, use === 'value' ? { use, value } : { use });
    byComponent.set(component, own);
  }
  return Object.fromEntries(
    [...byComponent].map(([component, own]) => [
      component,
      Object.fromEntries(own),
    ]),
  );
}
