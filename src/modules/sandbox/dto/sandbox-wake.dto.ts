import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class SandboxSpaceAddressDto {
  @ApiProperty({ example: 'notes-7f3a.try.example.com' })
  @IsString()
  @MinLength(1)
  @MaxLength(260)
  host: string;
}

export class SandboxSpaceStateDto {
  @ApiProperty({ enum: ['awake', 'asleep'] })
  state: 'awake' | 'asleep';
}
