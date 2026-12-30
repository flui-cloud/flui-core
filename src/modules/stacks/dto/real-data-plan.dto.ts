import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { DATA_KEY_USES, DataKeyUse } from '../core/data-keys.core';
import {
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
} from '../data/real/real-data.core';
import { saidIn } from '../core/copy-notes.core';
import { StackInstancePlanDto } from './stack-instance-plan.dto';
import { DataChoiceDto } from './data-choice.dto';
import { CopyPlanRefusalDto } from './stack-copy.dto';
import { CopyNoteDto, NOTED } from './copy-note.dto';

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
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string;

  @ApiProperty({ example: 'postgres' })
  @Sensitivity(Sensitivity.PUBLIC)
  engine: string;

  @ApiProperty({ description: 'The database of that server that is copied.' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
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
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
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
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  component: string;

  @ApiProperty({ example: 'FIELD_ENCRYPTION_KEY' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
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

  @ApiProperty({
    description:
      'True for files Flui does not recognise: they are copied only when the request also has `stopOriginal`, and it is refused without.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  onlyStopped: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Why files with `onlyStopped` cannot be copied now, as the request would say it: the original cannot be stopped, or they cannot go to another cluster. The same whatever is chosen. Null: they can, and it is null without `onlyStopped`. How long all that is chosen takes, and a backup chosen beside them, are said by `stop` once they are chosen.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  stopRefused: string | null;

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
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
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

  @ApiProperty({ type: [CopyNoteDto], description: NOTED })
  @Sensitivity(Sensitivity.PUBLIC)
  noted: CopyNoteDto[];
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
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  startsEmpty: string[];

  @ApiProperty({ type: [DataKeyDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  dataKeys: DataKeyDto[];

  @ApiProperty({
    type: [String],
    description:
      'Databases no step is declared as anonymizing. With any here, the request also needs `withoutAnonymization`.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  notAnonymized: string[];

  @ApiProperty({
    type: [String],
    description:
      'Databases whose backup may turn out not to fit once it is loaded, because its size or the version it goes into is not known. With any here, the request also needs `uncheckedBackups`.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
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

  @ApiProperty({ type: [CopyNoteDto], description: NOTED })
  @Sensitivity(Sensitivity.PUBLIC)
  noted: CopyNoteDto[];

  @ApiProperty({ description: 'What has to be typed in `confirm`.' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  confirm: string;
}

export class StackInstanceWithDataPlanDto extends StackInstancePlanDto {
  @ApiProperty({ type: RealDataPlanDto })
  @Sensitivity(Sensitivity.PUBLIC)
  realData: RealDataPlanDto;
}

export const realDataPlanDto = (
  { keys, choices, stop, noted, ...found }: ForeseenRealData,
  confirm: string,
): RealDataPlanDto => ({
  ...found,
  ...saidIn(noted),
  stop: stop && { ...stop, ...saidIn(stop.noted) },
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
