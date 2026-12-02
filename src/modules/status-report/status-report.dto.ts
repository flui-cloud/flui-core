import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class StatusReportDestinationDto {
  @ApiProperty({
    description: 'Where the pilot centre receives reports, over https.',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  url: string;

  @ApiProperty({ description: 'The token the centre gave this installation.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  token: string;
}
