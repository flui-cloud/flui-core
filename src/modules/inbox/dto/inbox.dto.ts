import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsIn,
  IsOptional,
  IsUUID,
} from 'class-validator';
import {
  INBOX_KIND,
  INBOX_STATE,
  InboxKind,
  InboxTone,
  ShownInboxState,
  shownState,
} from '../inbox.core';
import { InboxItemEntity } from '../entities/inbox-item.entity';

export const INBOX_VIEWS = ['inbox', 'waiting', 'archived'] as const;
export type InboxView = (typeof INBOX_VIEWS)[number];

export class InboxQueryDto {
  @ApiPropertyOptional({
    enum: INBOX_VIEWS,
    description:
      'inbox: what is not archived. waiting: what still needs your answer, archived or not. archived: what you put away.',
  })
  @IsOptional()
  @IsIn(INBOX_VIEWS)
  view?: InboxView;
}

export class InboxItemsDto {
  @ApiProperty({ type: [String], format: 'uuid' })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(500)
  @IsUUID(undefined, { each: true })
  ids: string[];
}

export class InboxReadDto {
  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    description: 'Leave it out to mark everything as read.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID(undefined, { each: true })
  ids?: string[];
}

export class InboxItemDto {
  @ApiProperty() id: string;
  @ApiProperty({ enum: Object.values(INBOX_KIND) }) kind: InboxKind;
  @ApiProperty({ enum: [...Object.values(INBOX_STATE), 'expired'] })
  state: ShownInboxState;
  @ApiProperty({ enum: ['info', 'success', 'warning', 'error'] })
  tone: InboxTone;
  @ApiProperty() title: string;
  @ApiPropertyOptional({
    description:
      'All that is asked, for a request whose title had no room for it.',
  })
  sentence?: string;
  @ApiPropertyOptional() body?: string;
  @ApiPropertyOptional({ description: 'A page of the dashboard.' })
  link?: string;
  @ApiPropertyOptional() linkLabel?: string;
  @ApiPropertyOptional() applicationId?: string;
  @ApiPropertyOptional() projectId?: string;
  @ApiPropertyOptional() clusterId?: string;
  @ApiPropertyOptional({ description: 'Until when it can be answered.' })
  openUntil?: Date;
  @ApiProperty() read: boolean;
  @ApiProperty() archived: boolean;
  @ApiProperty() createdAt: Date;
  @ApiProperty() changedAt: Date;
}

export class InboxCountsDto {
  @ApiProperty({ description: 'Not read yet, among what is not archived.' })
  unread: number;
  @ApiProperty({ description: 'Still needs your answer, archived or not.' })
  waiting: number;
}

export class InboxDto extends InboxCountsDto {
  @ApiProperty({ type: [InboxItemDto] }) items: InboxItemDto[];
}

export function toInboxItemDto(
  item: InboxItemEntity,
  now: Date = new Date(),
  sentence?: string,
): InboxItemDto {
  return {
    id: item.id,
    kind: item.kind,
    state: shownState(item, now),
    tone: item.tone,
    title: item.title,
    sentence,
    body: item.body ?? undefined,
    link: item.link ?? undefined,
    linkLabel: item.linkLabel ?? undefined,
    applicationId: item.applicationId ?? undefined,
    projectId: item.projectId ?? undefined,
    clusterId: item.clusterId ?? undefined,
    openUntil: item.openUntil ?? undefined,
    read: !!item.readAt,
    archived: !!item.archivedAt,
    createdAt: item.createdAt,
    changedAt: item.changedAt,
  };
}
