import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { DATA_ORIGINS, DATA_USES, HELD } from '../data/real/real-data.core';
import type { DataOrigin, DataUse, Held } from '../data/real/real-data.core';

export class DataChoiceDto {
  @ApiProperty({
    description: 'A component of the stack whose data can be copied.',
    example: 'cache',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  component: string;

  @ApiProperty({ enum: DATA_USES })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsIn(DATA_USES)
  use: DataUse;

  @ApiPropertyOptional({
    enum: HELD,
    description:
      'Needed with `copy` where `confirm` of that choice in the plan is not null, and the same as it. `messages`: whoever asks knows that the copy may do again the work that waits in them, such as email, charges and calls to other services. `secrets`: that whoever may use the copy can read them. `approximate`, for the files and SQLite databases of an application of the catalog, where Flui knows what is on its volume: that they are taken while it goes on using them, so they are not all of the same moment and may not match what its database says.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsIn(HELD)
  confirm?: Held;

  @ApiPropertyOptional({
    enum: DATA_ORIGINS,
    description:
      'Where copied data comes from. `live`, or nothing: the original as it is now. `backup`: one of its backups, for PostgreSQL and MariaDB.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsIn(DATA_ORIGINS)
  from?: DataOrigin;

  @ApiPropertyOptional({
    description:
      'With `from: backup`, and without `artifactId` and `at`: a new backup of the original is taken first, by what backs it up already, and stays among its others. The copy is as it was until that is there. Needs the original to run, and whoever asks to be allowed to change it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  fresh?: boolean;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'With `from: backup`, which one. In a plan, one left out is the last before `at`, or the last of all. To have it copied, the one the plan shows is needed.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsUUID()
  artifactId?: string;

  @ApiPropertyOptional({
    format: 'date-time',
    description:
      'With `from: backup`, the moment the data is brought to, after the backup was taken. Only where `moments` of the plan is true. Without it, the data is as it was saved.',
    example: '2026-12-20T10:00:00Z',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsString()
  @MaxLength(40)
  at?: string;
}
