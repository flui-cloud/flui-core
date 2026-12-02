import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

export class SecurityUpdatesDto {
  @ApiProperty({
    description:
      "Whether every node of the cluster installs the operating system's security updates on its own.",
  })
  @IsBoolean()
  enabled: boolean;
}
