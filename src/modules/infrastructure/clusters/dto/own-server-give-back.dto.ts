import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../../mask/decorators/sensitivity.decorator';

export class OwnServerGiveBackCommandDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'One line to run on the server, as root or as a user with sudo; it needs nothing but the server itself',
  })
  command: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'The same line for a shell that is already root',
  })
  rootCommand: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'The script the line carries, to read before running it; it prints FLUI_SERVER_GIVEN_BACK when everything came off',
  })
  script: string;
}
