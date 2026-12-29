import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import type { RealDataView } from '../data/real/real-data.core';
import { DataChoiceDto } from './data-choice.dto';

export class DataCheckDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  component: string;

  @ApiProperty({ example: 'anonymize' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  step: string;
}

export class RealDatabaseDto {
  @ApiProperty({ example: 'postgres' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string;

  @ApiProperty({
    type: [DataCheckDto],
    description:
      'The steps declared as anonymizing it whose own check then passed. Flui knows nothing more of what is in it. None: it counts as it is in the original.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  checkedBy: DataCheckDto[];
}

export class CopiedChoiceDto extends DataChoiceDto {
  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    description: 'With `from: backup`, when that backup was taken.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  takenAt?: string;
}

export class OriginalStoppedDto {
  @ApiProperty({ type: String, format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  since: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description:
      'It starts again by then, and later only when Flui itself is stopped, until Flui is back, or for an application that keeps files, until its last program has closed.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  until: string;
}

export class StackInstanceRealDataDto {
  @ApiProperty({ type: String, format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  askedAt: string;

  @ApiProperty({
    type: [CopiedChoiceDto],
    description:
      'Of every part whose data could be copied, whether it was: `copy`, or `empty` for one that started empty. Empty for a copy made before there was a choice.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  choices: CopiedChoiceDto[];

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  copiedAt: string | null;

  @ApiProperty({
    enum: [
      'waiting',
      'copying',
      'preparing',
      'ready',
      'clearing',
      'cleared',
      'saved',
      'gone',
    ],
    description:
      '`waiting`: not begun. `copying`, `preparing`: only databases run. `ready`: the copy runs on it. `clearing`: it could not be made ready and is being removed, so some may still be there. `cleared`: it was removed, and nothing of the copy runs. `saved`: other data took its place, and what was saved of the copy is still in it. `gone`: other data took its place, and nothing of the copy is left.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  state: RealDataView['state'];

  @ApiProperty({
    description:
      'What was saved before an update has data of the original in it, whatever runs now, or a save that did not end left part of it. It goes with the instance, and a part also when the data is created again.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  saved: boolean;

  @ApiProperty({ type: [RealDatabaseDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  databases: RealDatabaseDto[];

  @ApiProperty({
    description:
      'True while no step declared as anonymizing passed its check on some of the data in it: names and addresses of people may be there as they are in the original.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  notAnonymized: boolean;

  @ApiProperty({
    type: OriginalStoppedDto,
    nullable: true,
    description:
      'The original is stopped for this copy now, and starts again by itself. Null when it is not.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  originalStopped: OriginalStoppedDto | null;
}
