import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { DATA_KEY_USES, DataKeyUse } from '../core/data-keys.core';
import { type AskedKey } from '../data/real/real-data.core';
import { MOST_STOPPED_MINUTES } from '../data/real/original-stop.core';
import {
  CreateStackInstanceDto,
  PlanStackInstanceDto,
} from './stack-instance-request.dto';
import { DataChoiceDto } from './data-choice.dto';

export * from './real-data-clauses';
export * from './real-data-plan.dto';

export class DataKeyChoiceDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  component: string;

  @ApiProperty({
    description: 'The variable that holds the key, as the plan lists it.',
    example: 'FIELD_ENCRYPTION_KEY',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name: string;

  @ApiProperty({
    enum: DATA_KEY_USES,
    description:
      '`new`: the copy has a key of its own, and what was encrypted with the original one can no longer be read. `reencrypt`: the commands its flui.yaml runs on `restored` get the original one as `FLUI_ORIGINAL_<name>`, once, to write the data again. `original`: the copy is given the key of the original.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsIn(DATA_KEY_USES)
  use: DataKeyUse;
}

export const DATA_KEYS =
  'What to do with the keys some of the copied data can only be read with. One left out is `new`.';

/** On an instance that is there already. */
const DATA_KEYS_LATER =
  'Only `reencrypt`, for an instance made with keys of its own: whether it has the ones of the original is settled when it is made.';

/** Null is nothing said, as leaving it out. */
const NullIsLeftOut = () =>
  Transform(({ value }: { value: unknown }) => value ?? undefined);

export const DataKeys = (description: string) =>
  applyDecorators(
    ApiPropertyOptional({ type: [DataKeyChoiceDto], description }),
    Sensitivity(Sensitivity.PUBLIC),
    IsOptional(),
    IsArray(),
    ArrayMaxSize(100),
    ValidateNested({ each: true }),
    Type(() => DataKeyChoiceDto),
    NullIsLeftOut(),
  );

const DATABASES =
  'For each component whose data can be copied, whether it is, or it starts empty as a new one does. One left out is copied, except Redis and Valkey, which start empty, the messages of Kafka and NATS, the secrets of OpenBao, and the files and SQLite databases of an application of the catalog, where Flui knows what is on its volume; with any filled from a backup, all that are left out start empty, so that nothing of now ends up beside older data. `choices` of the plan lists all of them. Any other volume, such as that of an application built from a repository, starts empty too, and is copied only with the original stopped: `onlyStopped` of its choice says so, and the request needs `stopOriginal`.';

/** On a copy that is there already. */
const DATABASES_LATER = `${DATABASES} For a permanent copy that stopped, one left out is as it was asked before.`;

/** On what copies it, where nothing may come along that was not shown. */
export const DATABASES_ASKED =
  'What is copied and what starts empty: every one of `choices` of the plan, as it was shown. One that is missing is refused. With none at all, everything Flui can copy is copied as it is now but Redis, Valkey, messages, secrets and files or, for a permanent copy that stopped, what was asked before; for a copy made on another cluster than the original it is refused.';

export const Databases = (description = DATABASES) =>
  applyDecorators(
    ApiPropertyOptional({
      type: [DataChoiceDto],
      description,
    }),
    Sensitivity(Sensitivity.PUBLIC),
    IsOptional(),
    IsArray(),
    ArrayMaxSize(100),
    ValidateNested({ each: true }),
    Type(() => DataChoiceDto),
    NullIsLeftOut(),
  );

export const Confirm = () =>
  applyDecorators(
    ApiProperty({
      description:
        'The name of the stack the data comes from, typed by a person who knows that real data is being copied.',
      example: 'Shop',
    }),
    Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true }),
    IsString(),
    IsNotEmpty(),
    MaxLength(255),
  );

export const WithoutAnonymization = () =>
  applyDecorators(
    ApiPropertyOptional({
      description:
        'Said on purpose: the data of a database that no step is declared as anonymizing may be used as it is. The copy says for as long as it exists that it holds it.',
    }),
    Sensitivity(Sensitivity.PUBLIC),
    IsOptional(),
    IsBoolean(),
  );

export const UncheckedBackups = () =>
  applyDecorators(
    ApiPropertyOptional({
      description:
        'Said on purpose: a backup listed in `uncheckedBackups` of the plan is tried although nobody can tell whether it fits, and what the copy holds now is removed before it is.',
    }),
    Sensitivity(Sensitivity.PUBLIC),
    IsOptional(),
    IsBoolean(),
  );

export const StopOriginal = () =>
  applyDecorators(
    ApiPropertyOptional({
      minimum: 1,
      maximum: MOST_STOPPED_MINUTES,
      description:
        'Said on purpose, by a person who was shown `stop` of the plan: that the original may be stopped while the last of its files and all of its databases are copied, so that they are of one moment. The value is `stop.minutes`, and when it would take longer by now it is refused. `stop.notes` says what can keep it stopped past `stop.mostMinutes`. Needed for a choice with `onlyStopped`. Left out, nothing of the original stops.',
    }),
    Sensitivity(Sensitivity.PUBLIC),
    IsOptional(),
    IsInt(),
    Min(1),
    Max(MOST_STOPPED_MINUTES),
  );

export class PlanStackInstanceWithDataDto extends PlanStackInstanceDto {
  @DataKeys(DATA_KEYS)
  dataKeys?: DataKeyChoiceDto[];

  @Databases()
  databases?: DataChoiceDto[];
}

export class CreateStackInstanceWithDataDto extends CreateStackInstanceDto {
  @Confirm()
  confirm: string;

  @WithoutAnonymization()
  withoutAnonymization?: boolean;

  @UncheckedBackups()
  uncheckedBackups?: boolean;

  @StopOriginal()
  stopOriginal?: number;

  @DataKeys(DATA_KEYS)
  dataKeys?: DataKeyChoiceDto[];

  @Databases(DATABASES_ASKED)
  databases?: DataChoiceDto[];
}

export class PlanRecreateWithDataDto {
  @DataKeys(DATA_KEYS_LATER)
  dataKeys?: DataKeyChoiceDto[];

  @Databases(DATABASES_LATER)
  databases?: DataChoiceDto[];
}

export class RecreateWithDataDto {
  @Confirm()
  confirm: string;

  @WithoutAnonymization()
  withoutAnonymization?: boolean;

  @UncheckedBackups()
  uncheckedBackups?: boolean;

  @StopOriginal()
  stopOriginal?: number;

  @DataKeys(DATA_KEYS_LATER)
  dataKeys?: DataKeyChoiceDto[];

  @Databases(DATABASES_ASKED)
  databases?: DataChoiceDto[];
}

export const realDataAskOf = (
  {
    confirm,
    withoutAnonymization,
    uncheckedBackups,
    dataKeys,
    databases,
    stopOriginal,
  }: Partial<RecreateWithDataDto>,
  keyId?: string,
): Omit<RecreateWithDataDto, 'dataKeys'> & {
  dataKeys: AskedKey[];
  keyId?: string;
} => ({
  confirm,
  withoutAnonymization,
  uncheckedBackups,
  dataKeys: askedKeys(dataKeys),
  databases,
  stopOriginal: stopOriginal ?? undefined,
  keyId,
});

export const askedKeys = (asked: DataKeyChoiceDto[] = []): AskedKey[] =>
  asked.map(({ component, name, use }) => ({ component, variable: name, use }));
