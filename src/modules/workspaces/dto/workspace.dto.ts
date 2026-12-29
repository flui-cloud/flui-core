import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  IsCronSchedule,
  IsIanaTimezone,
} from '../../applications/validators/schedule.validators';
import { WORKSPACE_SIZES, WorkspaceSize } from '../workspace-manifests';
import { CHAT_STATE, ChatState } from '../workspace-chat.core';
import {
  AGENT_NAMES,
  FILES_BOUNDS,
  IDLE_BOUNDS,
  JOB_BOUNDS,
  JOB_REASON,
  JOB_STATUS,
  JobReason,
  JobStatus,
  TERMINAL_STATE,
  TerminalState,
  WORKSPACE_NAME_MAX,
  WORKSPACE_REASON,
  WORKSPACE_STATUS,
  WorkspaceReason,
  WorkspaceStatus,
} from '../workspaces.core';

const SIZE_NAMES = Object.keys(WORKSPACE_SIZES);
const PROJECTS_MAX = 20;
const COMMAND_MAX = 4_000;
/** A folder of the person's files, with nothing that climbs out of it. */
const FOLDER = /^\/work(\/(?!\.\.?(\/|$))[^/\0]+)*$/;

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class WorkspaceSettingsDto {
  @ApiPropertyOptional({
    enum: SIZE_NAMES,
    default: 'small',
    description: 'How much processor and memory it may use while it is on.',
  })
  @IsOptional()
  @IsIn(SIZE_NAMES)
  size?: WorkspaceSize;

  @ApiPropertyOptional({
    minimum: IDLE_BOUNDS.min,
    maximum: IDLE_BOUNDS.max,
    default: IDLE_BOUNDS.usual,
    description: 'Minutes without use after which it is turned off.',
  })
  @IsOptional()
  @IsInt()
  @Min(IDLE_BOUNDS.min)
  @Max(IDLE_BOUNDS.max)
  idleMinutes?: number;

  @ApiPropertyOptional({
    default: false,
    description:
      'Leave it on when nobody uses it. For timers kept by a program inside, which Flui cannot see.',
  })
  @IsOptional()
  @IsBoolean()
  keepOn?: boolean;

  @ApiPropertyOptional({
    type: [String],
    description:
      'The projects its programs may reach through Flui. None by default.',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(PROJECTS_MAX)
  @IsUUID('4', { each: true })
  projectIds?: string[];
}

export class CreateWorkspaceDto extends WorkspaceSettingsDto {
  @ApiProperty({ minLength: 1, maxLength: WORKSPACE_NAME_MAX })
  @Transform(trimmed)
  @IsString()
  @Length(1, WORKSPACE_NAME_MAX)
  name: string;

  @ApiProperty({ description: 'The cluster it runs on.' })
  @IsUUID()
  clusterId: string;

  @ApiPropertyOptional({
    minimum: FILES_BOUNDS.min,
    maximum: FILES_BOUNDS.max,
    default: FILES_BOUNDS.usual,
    description: 'Room for its files, in GB.',
  })
  @IsOptional()
  @IsInt()
  @Min(FILES_BOUNDS.min)
  @Max(FILES_BOUNDS.max)
  filesGb?: number;
}

export class UpdateWorkspaceDto extends WorkspaceSettingsDto {
  @ApiPropertyOptional({ minLength: 1, maxLength: WORKSPACE_NAME_MAX })
  @Transform(trimmed)
  @IsOptional()
  @IsString()
  @Length(1, WORKSPACE_NAME_MAX)
  name?: string;
}

export class StopWorkspaceDto {
  @ApiPropertyOptional({
    description: 'Stop it even though something is running in it.',
  })
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}

export class CloseTerminalDto {
  @ApiPropertyOptional({
    description: 'Close it even though something is running in it.',
  })
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}

export class DeleteWorkspaceDto {
  @ApiProperty({ description: 'Its name, typed to confirm.' })
  @IsString()
  @MaxLength(WORKSPACE_NAME_MAX)
  name: string;
}

export class WorkspaceNamedDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;
}

export class WorkspaceTerminalDto {
  @ApiProperty()
  name: string;

  @ApiProperty({ description: 'Whether somebody has it open now.' })
  attached: boolean;

  @ApiPropertyOptional({
    enum: Object.values(TERMINAL_STATE),
    description:
      'At the last look: a program is writing, a program went quiet and most likely waits for you, or there is only the shell.',
  })
  state?: TerminalState;
}

export class WorkspaceSeenChatDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ enum: AGENT_NAMES })
  agent: string;

  @ApiProperty({ enum: Object.values(CHAT_STATE) })
  state: ChatState;
}

export class WorkspaceDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ enum: Object.values(WORKSPACE_STATUS) })
  status: WorkspaceStatus;

  @ApiPropertyOptional({
    enum: Object.values(WORKSPACE_REASON),
    nullable: true,
    type: String,
  })
  reason: WorkspaceReason | null;

  @ApiProperty()
  statusSince: Date;

  @ApiProperty({ type: WorkspaceNamedDto })
  cluster: WorkspaceNamedDto;

  @ApiProperty({ type: [WorkspaceNamedDto] })
  projects: WorkspaceNamedDto[];

  @ApiProperty({ enum: SIZE_NAMES })
  size: WorkspaceSize;

  @ApiProperty()
  filesGb: number;

  @ApiProperty()
  idleMinutes: number;

  @ApiProperty()
  keepOn: boolean;

  @ApiProperty({
    type: [String],
    description: 'The programs running in it at the last look.',
  })
  running: string[];

  @ApiProperty({ type: [WorkspaceTerminalDto] })
  terminals: WorkspaceTerminalDto[];

  @ApiProperty({
    type: [WorkspaceSeenChatDto],
    description: 'The conversations with its agents at the last look.',
  })
  chats: WorkspaceSeenChatDto[];

  @ApiPropertyOptional({
    nullable: true,
    type: Date,
    description: 'When it will be turned off if nobody uses it.',
  })
  offAt: Date | null;

  @ApiPropertyOptional({
    nullable: true,
    type: Date,
    description: 'When a scheduled job turns it on by itself.',
  })
  nextOnAt: Date | null;

  @ApiProperty({ description: 'Its scheduled jobs are on hold.' })
  jobsPaused: boolean;

  @ApiProperty({
    description: 'Stopped by whoever runs the installation.',
  })
  blocked: boolean;

  @ApiPropertyOptional({ nullable: true, type: String })
  backupDestinationId: string | null;

  @ApiPropertyOptional({ nullable: true, type: Date })
  lastBackupAt: Date | null;

  @ApiPropertyOptional({ nullable: true, type: String })
  lastBackupError: string | null;

  @ApiProperty()
  createdAt: Date;
}

export class WorkspaceSizeDto {
  @ApiProperty({ enum: SIZE_NAMES })
  name: WorkspaceSize;

  @ApiProperty()
  label: string;

  @ApiProperty({ description: 'Processors it may use.' })
  cpus: number;

  @ApiProperty({ description: 'Memory it may use, in MiB.' })
  memoryMi: number;
}

export class WorkspaceClusterDto extends WorkspaceNamedDto {
  @ApiProperty({
    description: 'Whether its servers confirm that they keep Workspaces apart.',
  })
  ready: boolean;
}

export class WorkspaceAgentDto {
  @ApiProperty({ enum: AGENT_NAMES })
  name: string;

  @ApiProperty()
  label: string;

  @ApiProperty()
  maker: string;

  @ApiPropertyOptional({
    nullable: true,
    type: String,
    description: 'The version installed in this Workspace, if it is.',
  })
  version: string | null;

  @ApiProperty({
    description:
      'Whether a plan of its maker works in the conversations here, or only in its terminal.',
  })
  planInChat: boolean;
}

export class WorkspaceChatDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ enum: AGENT_NAMES })
  agent: string;

  @ApiProperty({ description: 'What people call the agent.' })
  label: string;

  @ApiPropertyOptional({
    nullable: true,
    type: String,
    description: 'How it began.',
  })
  title: string | null;

  @ApiProperty({ description: 'The folder the agent works in.' })
  folder: string;

  @ApiProperty({
    enum: Object.values(CHAT_STATE),
    description:
      'Asking waits for its owner. Off starts again with the next message.',
  })
  state: ChatState;

  @ApiProperty({ description: 'Its last turn ended with something wrong.' })
  failed: boolean;

  @ApiProperty({ description: 'Its owner stopped its last turn.' })
  stopped: boolean;

  @ApiProperty()
  updatedAt: string;
}

export class WorkspaceOptionsDto {
  @ApiProperty({ description: 'Whether you may have a Workspace here.' })
  allowed: boolean;

  @ApiProperty({ description: 'How many one person may have.' })
  max: number;

  @ApiProperty({ type: [WorkspaceSizeDto] })
  sizes: WorkspaceSizeDto[];

  @ApiProperty({ type: [WorkspaceClusterDto] })
  clusters: WorkspaceClusterDto[];

  @ApiProperty({
    description:
      'Whether Claude Code answers in the page of Flui while signed in with a Claude plan. Otherwise it needs an API key there.',
  })
  claudePlanInChat: boolean;
}

export class WorkspaceFolderDto {
  @ApiProperty({ example: '/work/shop' })
  path: string;

  @ApiProperty({ description: 'Whether it is a Git repository.' })
  repository: boolean;

  @ApiPropertyOptional({ nullable: true, type: String })
  branch: string | null;

  @ApiPropertyOptional({
    nullable: true,
    type: String,
    description: 'The folder this one is a separate copy of.',
  })
  copyOf: string | null;
}

/** What whoever runs the installation sees: that it is there, never what is in it. */
export class InstallationWorkspaceDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiPropertyOptional({ nullable: true, type: String })
  owner: string | null;

  @ApiProperty({ type: WorkspaceNamedDto })
  cluster: WorkspaceNamedDto;

  @ApiProperty({ enum: SIZE_NAMES })
  size: WorkspaceSize;

  @ApiProperty({ enum: Object.values(WORKSPACE_STATUS) })
  status: WorkspaceStatus;

  @ApiProperty()
  statusSince: Date;

  @ApiProperty()
  blocked: boolean;

  @ApiPropertyOptional({
    type: Boolean,
    nullable: true,
    description:
      'Whether its server refuses to write past the size it was given. Null until it was turned on once.',
  })
  sizeHeld: boolean | null;
}

export class CreateWorkspaceJobDto {
  @ApiProperty({ minLength: 1, maxLength: WORKSPACE_NAME_MAX })
  @Transform(trimmed)
  @IsString()
  @Length(1, WORKSPACE_NAME_MAX)
  name: string;

  @ApiProperty({
    maxLength: COMMAND_MAX,
    description: 'What to run in the Workspace, as typed in a terminal.',
  })
  @Transform(trimmed)
  @IsString()
  @Length(1, COMMAND_MAX)
  command: string;

  @ApiPropertyOptional({ default: '/work', example: '/work/shop' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  @Matches(FOLDER, { message: 'folder must be /work or a folder inside it' })
  folder?: string;

  @ApiProperty({ example: '0 9 * * 1-5' })
  @IsCronSchedule()
  schedule: string;

  @ApiProperty({ example: 'Europe/Rome' })
  @IsIanaTimezone()
  timezone: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({
    minimum: JOB_BOUNDS.lateMinutes.min,
    maximum: JOB_BOUNDS.lateMinutes.max,
    default: JOB_BOUNDS.lateMinutes.usual,
    description: 'How late it may still start. After that it is skipped.',
  })
  @IsOptional()
  @IsInt()
  @Min(JOB_BOUNDS.lateMinutes.min)
  @Max(JOB_BOUNDS.lateMinutes.max)
  lateMinutes?: number;

  @ApiPropertyOptional({
    minimum: JOB_BOUNDS.timeoutMinutes.min,
    maximum: JOB_BOUNDS.timeoutMinutes.max,
    default: JOB_BOUNDS.timeoutMinutes.usual,
    description: 'How long it may run before it is ended.',
  })
  @IsOptional()
  @IsInt()
  @Min(JOB_BOUNDS.timeoutMinutes.min)
  @Max(JOB_BOUNDS.timeoutMinutes.max)
  timeoutMinutes?: number;
}

export class UpdateWorkspaceJobDto extends PartialType(CreateWorkspaceJobDto) {}

export class WorkspaceJobRunDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  jobId: string;

  @ApiProperty()
  jobName: string;

  @ApiProperty({ enum: Object.values(JOB_STATUS) })
  status: JobStatus;

  @ApiPropertyOptional({
    enum: Object.values(JOB_REASON),
    nullable: true,
    type: String,
  })
  reason: JobReason | null;

  @ApiProperty({ description: 'When it was to run.' })
  dueAt: Date;

  @ApiPropertyOptional({
    nullable: true,
    type: Date,
    description: 'When it did.',
  })
  startedAt: Date | null;

  @ApiPropertyOptional({ nullable: true, type: Date })
  finishedAt: Date | null;

  @ApiPropertyOptional({ nullable: true, type: Number })
  exitCode: number | null;

  @ApiProperty({
    description: 'Earlier times that went by with it while Flui was off.',
  })
  skipped: number;
}

export class WorkspaceJobDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiPropertyOptional({
    description: 'Left out for an agent: people keep secrets in commands.',
  })
  command?: string;

  @ApiProperty()
  folder: string;

  @ApiProperty()
  schedule: string;

  @ApiProperty()
  timezone: string;

  @ApiProperty()
  enabled: boolean;

  @ApiProperty()
  lateMinutes: number;

  @ApiProperty()
  timeoutMinutes: number;

  @ApiPropertyOptional({ nullable: true, type: Date })
  nextAt: Date | null;

  @ApiPropertyOptional({ nullable: true, type: WorkspaceJobRunDto })
  last: WorkspaceJobRunDto | null;
}
