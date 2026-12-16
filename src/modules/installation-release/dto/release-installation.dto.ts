import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsDefined } from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class ReleaseInstallationDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Also delete the backups in the storage Flui provisioned, and the buckets it created when nothing else is left in them. The DNS records are withdrawn either way.',
  })
  @IsDefined()
  @IsBoolean()
  deleteBackups: boolean;
}
