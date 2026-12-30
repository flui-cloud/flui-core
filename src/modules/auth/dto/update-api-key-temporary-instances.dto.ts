import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

export class UpdateApiKeyTemporaryInstancesDto {
  @ApiProperty({
    description:
      'True: the key may change only temporary instances and what they run, ' +
      'in the projects it reaches. False: this limit is lifted; the lists of ' +
      'projects and applications stay as they are.',
  })
  @IsBoolean()
  temporaryInstancesOnly: boolean;
}
