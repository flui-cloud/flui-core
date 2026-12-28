import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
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
import { placeClause } from '../../action-cycle/copy-target.core';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { DATA_KEY_USES, DataKeyUse } from '../core/data-keys.core';
import {
  type AskedKey,
  DATA_ORIGINS,
  DATA_USES,
  type DataOrigin,
  type DataUse,
  HELD,
  type Held,
  NO_BACKUPS,
  type NoBackups,
  NO_NEW_BACKUP,
  type NoNewBackup,
  type ForeseenRealData,
  momentLabel,
} from '../data/real/real-data.core';
import { MOST_STOPPED_MINUTES } from '../data/real/original-stop.core';
import {
  CreateStackInstanceDto,
  PlanStackInstanceDto,
} from './stack-instance-request.dto';
import { DataChoiceDto } from './data-choice.dto';
import { StackInstancePlanDto } from './stack-instance-response.dto';
import { CopyPlanRefusalDto } from './stack-copy.dto';

export class DataKeyChoiceDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  component: string;

  @ApiProperty({
    description: 'The variable that holds the key, as the plan lists it.',
    example: 'FIELD_ENCRYPTION_KEY',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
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
  'For each component whose data can be copied, whether it is, or it starts empty as a new one does. One left out is copied, except Redis and Valkey, which start empty, the messages of Kafka and NATS, the secrets of OpenBao, and the files and SQLite databases of an application of the catalog, where Flui knows what is on its volume; with any filled from a backup, all that are left out start empty, so that nothing of now ends up beside older data. `choices` of the plan lists all of them. Any other volume, such as that of an application built from a repository, cannot be copied and starts empty, and `notes` says so.';
/** On a copy that is there already. */
const DATABASES_LATER = `${DATABASES} For a permanent copy that stopped, one left out is as it was asked before.`;
/** On what copies it, where nothing may come along that was not shown. */
export const DATABASES_ASKED =
  'What is copied and what starts empty: every one of `choices` of the plan, as it was shown. One that is missing is refused. With none at all, everything Flui can copy is copied as it is now but Redis, Valkey, messages, secrets and the files of applications of the catalog or, for a permanent copy that stopped, what was asked before; for a copy made on another cluster than the original it is refused.';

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
    Sensitivity(Sensitivity.TENANT_IDENTITY),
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
        'Said on purpose, by a person who was shown `stop` of the plan: that the original may be stopped while the last of its files and all of its databases are copied, so that they are of one moment. The value is `stop.minutes`, and when it would take longer by now it is refused. `stop.notes` says what can keep it stopped past `stop.mostMinutes`. Left out, nothing of the original stops.',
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

export class CopiedBackupDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  artifactId: string;

  @ApiProperty({ type: String, format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  takenAt: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description:
      'The moment the data in the copy is of: the one asked for, or when the backup was taken.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  dataAt: string;
}

export class CopiedDatabaseDto {
  @ApiProperty({ example: 'postgres' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  name: string;

  @ApiProperty({ example: 'postgres' })
  @Sensitivity(Sensitivity.PUBLIC)
  engine: string;

  @ApiProperty({ description: 'The database of that server that is copied.' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  database: string;

  @ApiProperty({ type: String, nullable: true, example: '17' })
  @Sensitivity(Sensitivity.PUBLIC)
  version: string | null;

  @ApiProperty({
    description: 'How many tables it has. 0 for what has no tables.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  tables: number;

  @ApiProperty({
    description:
      'How big it is in the original, or was when its backup was taken. When a backup does not say, what the original takes now, or 0: `notes` says so.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  bytes: number;

  @ApiProperty({ description: 'The volume the copy needs to take it.' })
  @Sensitivity(Sensitivity.PUBLIC)
  neededBytes: number;

  @ApiProperty({ description: 'The volume the copy has.' })
  @Sensitivity(Sensitivity.PUBLIC)
  roomBytes: number;

  @ApiProperty({
    type: [String],
    description:
      'The steps of a flui.yaml declared as anonymizing it (`anonymizes: true`), each with its check. None: it stays as it is in the original.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  anonymizedBy: string[];

  @ApiProperty({
    type: CopiedBackupDto,
    nullable: true,
    description:
      'The backup it is filled from. Null: it is copied from the original as it is now or, with `fresh` of its choice, from a backup that is taken first.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  backup: CopiedBackupDto | null;
}

export class DataKeyDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  component: string;

  @ApiProperty({ example: 'FIELD_ENCRYPTION_KEY' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  name: string;

  @ApiProperty({
    description:
      'True when Flui knows it of this application. Otherwise its name says so.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  known: boolean;

  @ApiProperty({ enum: DATA_KEY_USES })
  @Sensitivity(Sensitivity.PUBLIC)
  use: DataKeyUse;
}

export class OfferedBackupDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  artifactId: string;

  @ApiProperty({ type: String, format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  takenAt: string;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'What it takes in its storage, compressed.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  storedBytes: number | null;

  @ApiProperty({
    description:
      'True when it can be brought to a moment after it was taken, with `at`.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  moments: boolean;
}

export class NoBackupsDto {
  @ApiProperty({
    enum: NO_BACKUPS,
    description:
      '`none`: there is none that can still be read. `not_allowed`: whoever asks may not copy this data, and whether there are any is not said. `not_supported`: Flui does not fill it from a backup.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  code: NoBackups['code'];

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  reason: string;
}

export class NewBackupDto {
  @ApiProperty({
    description:
      'True when nothing is known against it. The plan of a choice with `fresh` still looks at the version of the database and at the room for it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  possible: boolean;

  @ApiPropertyOptional({
    enum: NO_NEW_BACKUP,
    description:
      'Why not. `not_protected`: nothing backs it up now. `no_destination`: its backups have no storage to go to. `unreachable`: the cluster of the original cannot be asked. `not_allowed`: whoever asks may not copy this data, or may not change the original, which having it backed up needs (`app:write`). `not_supported`: Flui does not fill it from a backup.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  code?: NoNewBackup['code'];

  @ApiPropertyOptional({ description: 'The same, in words.' })
  @Sensitivity(Sensitivity.PUBLIC)
  reason?: string;
}

export class ChosenDataDto extends OmitType(DataChoiceDto, ['confirm']) {
  @ApiProperty({
    enum: HELD,
    nullable: true,
    description:
      'What to send as `confirm` to have it copied. Null: nothing more has to be said of it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  confirm: Held | null;

  @ApiProperty({ example: 'redis' })
  @Sensitivity(Sensitivity.PUBLIC)
  engine: string;

  @ApiProperty({
    enum: DATA_USES,
    isArray: true,
    description:
      'What `use` can be. Only `empty` where the copy is on another cluster and there is no backup Flui can load of it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  uses: readonly DataUse[];

  @ApiProperty({
    enum: DATA_ORIGINS,
    isArray: true,
    description:
      'What `from` can be: only `backup` on another cluster than the original, and nothing for what cannot go there.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  origins: readonly DataOrigin[];

  @ApiProperty({
    type: [OfferedBackupDto],
    description:
      'The last backups it can be filled from, the newest first, up to 20. With none, `noBackups` says why.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  backups: OfferedBackupDto[];

  @ApiProperty({
    description: 'True when `moments` of any of `backups` is.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  moments: boolean;

  @ApiPropertyOptional({
    type: NoBackupsDto,
    description: 'Why `backups` is empty. Left out when it is not.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  noBackups?: NoBackupsDto;

  @ApiPropertyOptional({
    type: NewBackupDto,
    description:
      'Whether a new backup can be asked for, with `fresh`, and why not.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  newBackup?: NewBackupDto;
}

export class StopOriginalDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  possible: boolean;

  @ApiProperty({ description: 'About how long it would be stopped.' })
  @Sensitivity(Sensitivity.PUBLIC)
  minutes: number;

  @ApiProperty({
    description:
      'After this its applications start again, and what was copied is thrown away. Only two things make it longer: Flui itself is stopped, or the last program of an application that keeps files does not close or its server does not answer, which is waited for up to an hour.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  mostMinutes: number;

  @ApiProperty({
    type: [String],
    description: 'What of the original would not answer meanwhile.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  applications: string[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Why it cannot be asked for. Null when it can.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  reason: string | null;

  @ApiProperty({
    type: [String],
    description: 'What a person has to know before they say yes to it.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];
}

export class RealDataPlanDto {
  @ApiProperty({
    type: [ChosenDataDto],
    description:
      'Every component whose data can be copied, and whether it would be. Send `component`, `use`, `from`, `fresh`, `artifactId` and `at` of any of them in `databases` to see it otherwise, and of all of them to have it copied as it was shown.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  choices: ChosenDataDto[];

  @ApiProperty({ type: [CopiedDatabaseDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  databases: CopiedDatabaseDto[];

  @ApiProperty({
    type: [String],
    description: 'Components whose data is not copied and starts empty.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  startsEmpty: string[];

  @ApiProperty({ type: [DataKeyDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  dataKeys: DataKeyDto[];

  @ApiProperty({
    type: [String],
    description:
      'Databases no step is declared as anonymizing. With any here, the request also needs `withoutAnonymization`.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  notAnonymized: string[];

  @ApiProperty({
    type: [String],
    description:
      'Databases whose backup may turn out not to fit once it is loaded, because its size or the version it goes into is not known. With any here, the request also needs `uncheckedBackups`.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  uncheckedBackups: string[];

  @ApiProperty({
    type: StopOriginalDto,
    nullable: true,
    description:
      'What it would take to have files and databases of one moment, with the original stopped meanwhile. It never is unless `stopOriginal` says so. Null when nothing can be copied.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  stop: StopOriginalDto | null;

  @ApiProperty({ type: [CopyPlanRefusalDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  refused: CopyPlanRefusalDto[];

  @ApiProperty({ type: [String] })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];

  @ApiProperty({ description: 'What has to be typed in `confirm`.' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  confirm: string;
}

export class StackInstanceWithDataPlanDto extends StackInstancePlanDto {
  @ApiProperty({ type: RealDataPlanDto })
  @Sensitivity(Sensitivity.PUBLIC)
  realData: RealDataPlanDto;
}

/** A word of an unchecked request, as it can be put in a question. */
export const quoted = (value: unknown): string | undefined =>
  typeof value === 'string' && value
    ? JSON.stringify(value.slice(0, 100))
    : undefined;

/** `takenAt` is put there by Flui, null for a backup it does not know. */
type SaidOfData = Partial<DataChoiceDto> & { takenAt?: string | null };

const takenClause = (takenAt: SaidOfData['takenAt']) => {
  if (takenAt === null) return ', which Flui does not know';
  return takenAt ? ` of ${momentLabel(takenAt)}` : '';
};

const backupClause = ({ from, fresh, artifactId, at, takenAt }: SaidOfData) => {
  if (from !== 'backup') return '';
  if (fresh) return ' from a new backup of it';
  const which = quoted(artifactId);
  return [
    ` from its backup${which ? ` ${which}${takenClause(takenAt)}` : ', without saying which'}`,
    quoted(at) && ` as it was at ${quoted(at)}`,
  ]
    .filter(Boolean)
    .join('');
};

/** That the original stops meanwhile, for whoever approves it. */
const stopClause = (body: unknown): string | undefined => {
  const { stopOriginal: minutes } = (body ?? {}) as { stopOriginal?: unknown };
  if (minutes === undefined || minutes === null) return undefined;
  const long = Number.isInteger(minutes)
    ? ` for about ${Number(minutes)} minutes`
    : '';
  return `stopping the applications of the original${long} while the last of it is copied, to start again after ${MOST_STOPPED_MINUTES} at the latest unless Flui itself stops, or an application that keeps files does not close, which is waited for up to an hour`;
};

/** Said of the whole request, whichever backup it is about. */
const uncheckedClause = (body: unknown): string | undefined =>
  (body as { uncheckedBackups?: unknown } | null | undefined)?.uncheckedBackups
    ? 'loading a backup even where nobody can tell whether it fits'
    : undefined;

const joined = (...parts: Array<string | undefined>): string | undefined =>
  parts.filter(Boolean).join(', ') || undefined;

/** Which data a request says it copies, and whether the original stops for it, for whoever approves it. Undefined when it says nothing of it. */
export const chosenDataClause = (body: unknown): string | undefined =>
  joined(choicesClause(body), uncheckedClause(body), stopClause(body));

function choicesClause(body: unknown): string | undefined {
  const { databases } = (body ?? {}) as { databases?: unknown };
  if (!Array.isArray(databases) || !databases.length) return undefined;
  const which = (use: DataUse) =>
    (databases as Array<Partial<DataChoiceDto> | null>)
      .flatMap((c) =>
        c?.use === use && quoted(c.component)
          ? [`${quoted(c.component)}${backupClause(c)}`]
          : [],
      )
      .join(', ');
  const empty = which('empty');
  const holding = (held: Held) =>
    (databases as Array<Partial<DataChoiceDto> | null>)
      .flatMap((c) =>
        c?.use === 'copy' && c.confirm === held
          ? (quoted(c.component) ?? [])
          : [],
      )
      .join(', ');
  const [messages, secrets, files] = [
    holding('messages'),
    holding('secrets'),
    holding('approximate'),
  ];
  return [
    `copying the data of ${which('copy') || 'nothing'}`,
    messages &&
      `the messages of ${messages} included, whose work the copy may do again`,
    secrets && `every secret in ${secrets} included`,
    files &&
      `the files of ${files} included${stopClause(body) ? '' : ', taken while it goes on using them and so not of one moment'}`,
    empty && `with ${empty} empty`,
  ]
    .filter(Boolean)
    .join(', ');
}

/** The same for one asked the first time, where saying nothing leaves the choice to Flui. */
export const dataClause = (body: unknown): string =>
  joined(
    choicesClause(body) ??
      'copying all the data it can but that of Redis and Valkey, messages, secrets and files, as it is now: which data was not said',
    uncheckedClause(body),
    stopClause(body),
  );

/** For an instance, whose name does not say where it is. */
export const instanceDataClause = (body: unknown): string =>
  joined(placeClause(body), dataClause(body));

/** For a copy that stopped, where what was chosen the last time stands beside its name. */
export const dataAgainClause = (body: unknown): string =>
  joined(
    placeClause(body),
    choicesClause(body) ?? 'copying what was chosen the last time',
    uncheckedClause(body),
    stopClause(body),
  );

/** Read by the person who approves it, in place of what the action says of itself. */
export const AS_IT_IS = {
  asks: takesItAsItIs,
  consequence:
    'What people wrote in the databases of the original is copied as it is, names and addresses included, or with the keys that protect some of it. Whoever may use the copy can read it. Nothing is written in the original.',
};

/** Whether a person has to be told more than that data is copied: it stays as it is, its keys go too, or the original stops for it. */
export function takesItAsItIs(body: unknown): boolean {
  const asked = body as Partial<RecreateWithDataDto> | null | undefined;
  return (
    !!asked?.withoutAnonymization ||
    (asked?.stopOriginal ?? null) !== null ||
    (asked?.dataKeys ?? []).some((k) => k.use === 'original')
  );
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

export const realDataPlanDto = (
  { keys, choices, ...found }: ForeseenRealData,
  confirm: string,
): RealDataPlanDto => ({
  ...found,
  choices: choices.map(({ destinationId: _, takenAt: __, ...c }) => ({
    ...c,
    uses: c.origins.length ? DATA_USES : ['empty'],
  })),
  dataKeys: keys.map(({ component, variable, known, use }) => ({
    component,
    name: variable,
    known,
    use,
  })),
  confirm,
});
