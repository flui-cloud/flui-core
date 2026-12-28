import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsUUID, ValidateIf } from 'class-validator';
import { COPY_STATUS, CopyStatus, CopyTrigger } from '../workspaces.core';

export class WorkspaceDestinationDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;
}

export class KeepWorkspaceCopiesDto {
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'Where a backup of its files goes every day; null for none.',
  })
  @ValidateIf((dto: KeepWorkspaceCopiesDto) => dto.destinationId !== null)
  @IsUUID()
  destinationId: string | null;
}

export class WorkspaceCopyDto {
  @ApiProperty()
  id: string;

  @ApiPropertyOptional({
    nullable: true,
    type: String,
    description: 'Null when that Workspace was deleted.',
  })
  workspaceId: string | null;

  @ApiProperty()
  workspaceName: string;

  @ApiProperty()
  destination: string;

  @ApiProperty({ enum: Object.values(COPY_STATUS) })
  status: CopyStatus;

  @ApiProperty({ enum: ['daily', 'manual'] })
  trigger: CopyTrigger;

  @ApiPropertyOptional({ nullable: true, type: Number })
  sizeBytes: number | null;

  @ApiProperty()
  createdAt: Date;

  @ApiPropertyOptional({ nullable: true, type: Date })
  finishedAt: Date | null;

  @ApiPropertyOptional({
    enum: Object.values(COPY_STATUS),
    nullable: true,
    type: String,
    description: 'How bringing it back last went.',
  })
  broughtBack: CopyStatus | null;

  @ApiPropertyOptional({ nullable: true, type: String })
  broughtBackTo: string | null;
}
