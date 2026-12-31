import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class StartNetworkSpeedTestDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'The id of a link of `GET network-speed`' })
  @IsString()
  @MaxLength(512)
  link: string;
}

export class NetworkSpeedTestDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  id: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  link: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: String, format: 'date-time' })
  startedAt: Date;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Null while it runs',
  })
  endedAt: Date | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Megabits a second from the first place of the link to the second. While it runs, so far',
  })
  forth: number | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'The other way. Null until the first way is over',
  })
  back: number | null;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Why there is no result',
  })
  problem: string | null;
}

export class NetworkSpeedTestsDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: NetworkSpeedTestDto, nullable: true })
  running: NetworkSpeedTestDto | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: [NetworkSpeedTestDto],
    description: 'The last one of each link',
  })
  last: NetworkSpeedTestDto[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'How many more may start in these 24 hours' })
  leftToday: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'Milliseconds before another may start' })
  waitMs: number;
}
