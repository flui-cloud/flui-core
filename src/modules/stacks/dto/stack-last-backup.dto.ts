import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import type { LastBackupState } from '../last-backup/last-backup-view';

export class RemoveStackInstanceDto {
  @ApiPropertyOptional({
    description:
      'true: its PostgreSQL and MariaDB databases are backed up first, and nothing is removed until every backup is stored; the removal preview says whether that can be done, where they go and what is not kept. Asked again on one whose backup could not be made, it is tried again. false: it goes without, also when it is waiting for a last backup. Left out: it goes without, and one that is waiting goes on waiting.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  lastBackup?: boolean;
}

/** An agent asks a person each time: what is stored outlives the instance, and what is given up cannot be had back. */
export const saysLastBackup = (body: unknown): boolean =>
  (body as RemoveStackInstanceDto | null | undefined)?.lastBackup != null;

export function lastBackupClause(body: unknown): string | undefined {
  const said = (body as RemoveStackInstanceDto | null | undefined)?.lastBackup;
  if (said === undefined || said === null) return undefined;
  return said === false
    ? 'without a last backup, also when one is still waited for'
    : 'after a last backup of its PostgreSQL and MariaDB databases, stored with the backups of the original ones';
}

export class LastBackupDatabaseDto {
  @ApiProperty({ example: 'shop-db' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string;

  @ApiProperty({
    example: 'Backups Falkenstein',
    description: 'The storage of the backups of the original database.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  destination: string;
}

export class PlannedLastBackupDto {
  @ApiProperty({
    description: 'Whether it can be removed with `lastBackup: true` now.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  possible: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Why not, or what happens first. Null when there is nothing to say.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  reason: string | null;

  @ApiProperty({ type: [LastBackupDatabaseDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  databases: LastBackupDatabaseDto[];

  @ApiProperty({
    type: [String],
    description: 'What goes with the instance all the same.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notKept: string[];

  @ApiProperty({
    type: Date,
    description: 'When one made now is deleted by itself.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  keptUntil: Date;
}

export class InstanceLastBackupDatabaseDto extends LastBackupDatabaseDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  stored: boolean;
}

export class InstanceLastBackupDto {
  @ApiProperty({
    enum: ['going', 'blocked', 'waking', 'asleep'],
    description:
      '`going`: it is being made, or tried again by itself. `blocked`: it cannot be made, nothing is removed and somebody has to choose. `waking`: the instance was asleep at its end and is woken for it. `asleep`: it could not be woken, so it stays until somebody chooses.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  state: LastBackupState;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Why it is blocked or asleep and what can be done, or why the last try failed.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  reason: string | null;

  @ApiProperty({ type: [InstanceLastBackupDatabaseDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  databases: InstanceLastBackupDatabaseDto[];

  @ApiProperty({
    description: 'Flui asked for it, as the previews of the stack are set up.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  automatic: boolean;
}
