import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import type { InstanceDataView } from '../data/instance-data.core';

export class StackInstanceDataStepDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  component: string;

  @ApiProperty({ example: 'migrate' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string;

  @ApiProperty({
    enum: ['step', 'verify', 'save', 'restore', 'copy', 'definitions'],
    description:
      '`step`: one of the `init` steps of flui.yaml. `verify`: the check of one. `save` and `restore`: Flui keeping what is on one volume, and putting it back. `copy`: Flui filling one from the original. `definitions`: Flui setting up a broker as the original is, or opening an empty secrets store; `log` says what came along and what did not.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  what: InstanceDataView['steps'][number]['what'];

  @ApiProperty({
    enum: ['empty', 'restored', 'update'],
    nullable: true,
    description: 'When flui.yaml says the step runs.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  on: InstanceDataView['steps'][number]['on'];

  @ApiProperty({ enum: ['starting', 'running', 'done', 'failed'] })
  @Sensitivity(Sensitivity.PUBLIC)
  state: InstanceDataView['steps'][number]['state'];

  @ApiProperty({ description: 'Its failure stops nothing.' })
  @Sensitivity(Sensitivity.PUBLIC)
  optional: boolean;

  @ApiProperty({ type: String, format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  startedAt: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  endedAt: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Why it failed.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  reason: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The end of what it printed, without the secrets Flui knows of the instance. Null for whoever may not read the logs of the application. What a step printed while it prepared data of the original is replaced by a sentence that says why, until that data is ready.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  log: string | null;
}

export class StackInstanceDataDto {
  @ApiProperty({
    type: [StackInstanceDataStepDto],
    description: 'What was run on its data, the oldest first.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  steps: StackInstanceDataStepDto[];

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'When all its data was saved, for `data/restore`. Null when nothing is saved.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  savedAt: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 4,
    description:
      'About how many minutes everything is stopped while its data is saved, every volume and reading it again included. Measured before anything stops, and kept for the next time. Above 60 the save is refused, with nothing stopped. Null before it was first measured, and once its data was made again.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  saveMinutes: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 3,
    description:
      'About how many minutes everything is stopped while what was saved is put back. Null when nothing is saved.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  restoreMinutes: number | null;

  @ApiProperty({
    type: [String],
    example: [
      'What "cache" has is in memory only. It is not saved, and goes each time it stops.',
    ],
    description:
      'What `saveData` does not save and `data/restore` does not change, each in a sentence. Show it before either. Whether some files have extended attributes, access lists or capabilities, which are not kept, is found out before the first save stops anything: until then one sentence says that it is not checked yet.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notKept: string[];

  @ApiProperty({
    type: [String],
    description: 'Steps that were left out, and why.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];
}

export class WaitingBackupDto {
  @ApiProperty({ example: 'postgres' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  component: string;

  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  artifactId: string;

  @ApiProperty({ type: String, format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  takenAt: string;
}
