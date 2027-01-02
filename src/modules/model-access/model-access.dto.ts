import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Sensitivity } from '../mask/decorators/sensitivity.decorator';
import type { ModelMonth, ModelUse } from './gateway-client';
import { AccessVariables, DEFAULT_VARIABLES } from './model-access.core';
import type {
  ModelAccessEntity,
  ModelAccessState,
} from './model-access.entity';
import type { OfferedSource } from './model-sources.service';

const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MODEL = /^[a-z0-9][a-z0-9-]*\/\S+$/;

export class AccessVariablesDto implements Partial<AccessVariables> {
  @ApiPropertyOptional({ default: DEFAULT_VARIABLES.address })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @Matches(VARIABLE)
  address?: string;

  @ApiPropertyOptional({ default: DEFAULT_VARIABLES.key })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @Matches(VARIABLE)
  key?: string;

  @ApiPropertyOptional({
    default: DEFAULT_VARIABLES.model,
    description: 'Carries the first model of the list.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @Matches(VARIABLE)
  model?: string;
}

export class GiveModelsDto {
  @ApiProperty({
    type: [String],
    example: ['mistral/open-large'],
    description:
      'The models the application may use, as the list of the cluster names them. The first is the one it is told to use.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @MaxLength(300, { each: true })
  @Matches(MODEL, { each: true })
  models: string[];

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description:
      'Tokens it may use in a calendar month, questions and answers together. Counted after each answer, so requests already on their way can go past it. Left out, the limit stays as it is; null removes it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsInt()
  @Min(1000)
  @Max(1_000_000_000_000)
  tokensPerMonth?: number | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description:
      'Requests it may make in a minute. Left out, the limit stays as it is; null removes it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  requestsPerMinute?: number | null;

  @ApiPropertyOptional({
    type: AccessVariablesDto,
    description: 'The variables the application reads them from.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @ValidateNested()
  @Type(() => AccessVariablesDto)
  variables?: AccessVariablesDto;

  @ApiPropertyOptional({
    description:
      'Let the model gateway run on the server that runs Flui, when the cluster has no other.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  allowOnControlServer?: boolean;
}

export class ModelAccessDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationName: string | null;

  @ApiProperty({ type: [String] })
  @Sensitivity(Sensitivity.PUBLIC)
  models: string[];

  @ApiPropertyOptional({ type: Number, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  tokensPerMonth: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  requestsPerMinute: number | null;

  @ApiProperty({
    type: AccessVariablesDto,
    description:
      'Where the application finds the address, the key and the model. It reads them when it starts.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  variables: AccessVariablesDto;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'Where a person writes the address and the key in the application, when it does not read them from its variables. Ask for a new key with `show` to see them.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  setIn: string | null;

  @ApiProperty({
    enum: ['waiting', 'ready', 'failed'],
    description:
      'With `waiting` the gateway is being installed or told: it takes a few minutes the first time on a cluster.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  state: ModelAccessState;

  @ApiPropertyOptional({ type: String, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  reason: string | null;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description:
      'Tokens it used this month, questions and answers together, as they are counted against its limit. Null when the gateway did not say.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  usedThisMonth: number | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    format: 'date-time',
    description: 'When that count starts again.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  monthEndsAt: string | null;

  static of(access: ModelAccessEntity, month?: ModelMonth): ModelAccessDto {
    return {
      applicationId: access.applicationId,
      applicationName: access.application?.name ?? null,
      models: access.models,
      tokensPerMonth: access.tokensPerMonth,
      requestsPerMinute: access.requestsPerMinute,
      variables: {
        address: access.variables.address,
        key: access.variables.key,
        model: access.variables.model,
      },
      setIn: access.variables.setIn ?? null,
      state: access.state,
      reason: access.reason,
      usedThisMonth: month?.tokens ?? null,
      monthEndsAt: month?.until ?? null,
    };
  }
}

export class RenewedKeyDto extends ModelAccessDto {
  @ApiPropertyOptional({
    description:
      'Where the applications of the cluster reach the models. Only when asked to show the key.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  address?: string;

  @ApiPropertyOptional({
    description:
      'The new key, as it is pasted into the application. Shown this once and only when asked.',
  })
  @Sensitivity(Sensitivity.CREDENTIAL, { conditional: true })
  key?: string;
}

export class ModelSourceDto implements OfferedSource {
  @ApiProperty({
    enum: ['provider', 'application'],
    description:
      'With `provider` what is asked leaves the cluster and reaches that provider; with `application` it is answered by an application of the cluster.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  kind: 'provider' | 'application';

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  label: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'Country the provider answers from, as it was declared. Flui does not check it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  country: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'The connection of the installation it is, for a provider.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  connectionId: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string | null;

  @ApiProperty({ type: [String] })
  @Sensitivity(Sensitivity.PUBLIC)
  models: string[];

  @ApiPropertyOptional({ type: String, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  problem: string | null;
}

export class ClusterModelsDto {
  @ApiProperty({
    enum: ['none', 'starting', 'running', 'failed'],
    description:
      'The gateway applications reach models through. Installed the first time one of them needs it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  gateway: 'none' | 'starting' | 'running' | 'failed';

  @ApiProperty({ type: [ModelSourceDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  sources: ModelSourceDto[];

  @ApiProperty({
    type: [String],
    description:
      'Providers whose models are not offered, because the key Flui has for them can also create and delete servers. Connect one that can only use models.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  withheld: string[];

  @ApiProperty({ type: [ModelAccessDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  applications: ModelAccessDto[];
}

export class ModelUseDto implements ModelUse {
  @ApiProperty()
  @IsString()
  @Sensitivity(Sensitivity.PUBLIC)
  model: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  requests: number;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  failed: number;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  promptTokens: number;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  completionTokens: number;
}
