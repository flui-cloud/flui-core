import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { PlannedLastBackupDto } from './stack-last-backup.dto';

export class InstanceRemovalItemDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  id: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string;
}

export class InstanceRemovalDatabaseDto extends InstanceRemovalItemDto {
  @ApiProperty({ type: String, nullable: true, example: 'postgres' })
  @Sensitivity(Sensitivity.PUBLIC)
  engine: string | null;
}

export class InstanceRemovalVolumeDto {
  @ApiProperty({ example: 'data' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string;

  @ApiProperty({ example: 'postgres' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  applicationName: string;

  @ApiProperty({ example: '10 GiB' })
  @Sensitivity(Sensitivity.PUBLIC)
  sizeLabel: string;
}

export class StackInstanceRemovalPreviewDto {
  @ApiProperty({ type: [InstanceRemovalItemDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  applications: InstanceRemovalItemDto[];

  @ApiProperty({ type: [InstanceRemovalDatabaseDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  databases: InstanceRemovalDatabaseDto[];

  @ApiProperty({ type: [InstanceRemovalVolumeDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  volumes: InstanceRemovalVolumeDto[];

  @ApiProperty({ example: 10737418240 })
  @Sensitivity(Sensitivity.PUBLIC)
  totalBytes: number;

  @ApiProperty({ example: '10 GiB' })
  @Sensitivity(Sensitivity.PUBLIC)
  totalLabel: string;

  @ApiProperty({
    description:
      'False when the cluster could not be read: no volumes then means "not known", never "no data".',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  volumesKnown: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'What to say before removing it. Null when nothing it holds can be lost.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  dataWarning: string | null;

  @ApiProperty({
    type: PlannedLastBackupDto,
    description:
      'What removing it with `lastBackup: true` would keep. It is not done unless asked for.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  lastBackup: PlannedLastBackupDto;

  @ApiProperty({ type: [String] })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];
}
