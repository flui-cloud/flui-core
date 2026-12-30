import { ApiProperty } from '@nestjs/swagger';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { StackInstanceState } from '../core/stack-instance-state.core';
import type {
  StackInstanceOrigin,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import { StackInstanceRealDataDto } from './stack-instance-real-data.dto';
import {
  StackInstanceDataDto,
  WaitingBackupDto,
} from './stack-instance-data.dto';
import { InstanceNetworkShownDto } from './instance-settings.dto';
import { VERSION_SOURCES } from './stack-copy-request.dto';
import { InstanceLastBackupDto } from './stack-last-backup.dto';

export * from './stack-instance-plan.dto';
export * from './stack-instance-real-data.dto';
export * from './stack-instance-data.dto';
export * from './stack-instance-removal.dto';

export class StackInstanceVersionDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  component: string;

  @ApiProperty({ enum: VERSION_SOURCES })
  @Sensitivity(Sensitivity.PUBLIC)
  from: StackInstanceVersion['from'];

  @ApiProperty({ example: 'feature/checkout' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  ref: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'For a pull request, the commit of it that runs. Null for every other version.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  commit: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The image that was, when it was asked for.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  digest: string | null;
}

export class StackInstancePullRequestDto {
  @ApiProperty({ example: 'acme/shop' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  repository: string;

  @ApiProperty({ example: 42 })
  @Sensitivity(Sensitivity.PUBLIC)
  number: number;

  @ApiProperty({ description: 'Whether its code is of another repository.' })
  @Sensitivity(Sensitivity.PUBLIC)
  fork: boolean;
}

export class StackInstanceOriginDto {
  @ApiProperty({ enum: ['dashboard', 'cli', 'mcp', 'api', 'pull_request'] })
  @Sensitivity(Sensitivity.PUBLIC)
  via: StackInstanceOrigin['via'];

  @ApiProperty({ type: StackInstancePullRequestDto, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  pullRequest: StackInstancePullRequestDto | null;
}

export class StackInstanceAddressDto {
  @ApiProperty({ example: 'web' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  component: string;

  @ApiProperty({ example: 'https://web-k3x9q2.preview.example.com' })
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER, { screenOnly: true })
  url: string;
}

export class StackInstanceRemainDto {
  @ApiProperty({ example: 'DNS record' })
  @Sensitivity(Sensitivity.PUBLIC)
  kind: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Where to find it: a cluster, a DNS zone, a repository.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  where: string | null;

  @ApiProperty({ type: String, nullable: true })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  reason: string | null;

  @ApiProperty({
    description:
      'True when Flui does not remove it by itself, because it cannot tell whose it is or it is kept outside the cluster.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  leftToYou: boolean;
}

export class StackInstanceSleepDto {
  @ApiProperty({ type: String, format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  since: string;

  @ApiProperty({
    enum: ['person', 'idle'],
    description: '`idle`: nobody had visited it for as long as the limits say.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  by: 'person' | 'idle';

  @ApiProperty({
    description:
      'Nothing of it runs any more. False while some of it still stops.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  stopped: boolean;
}

export class StackInstanceDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  id: string;

  @ApiProperty({ example: 'Shop (k3x9q2)' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string;

  @ApiProperty({
    description: 'Ends the name of everything in it.',
    example: 'k3x9q2',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  code: string;

  @ApiProperty({
    format: 'uuid',
    type: String,
    nullable: true,
    description: 'Null once its stack is gone.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  stackId: string | null;

  @ApiProperty({ format: 'uuid', type: String, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  projectId: string | null;

  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  clusterId: string;

  @ApiProperty({ enum: StackInstanceState, enumName: 'StackInstanceState' })
  @Sensitivity(Sensitivity.PUBLIC)
  state: StackInstanceState;

  @ApiProperty({
    type: StackInstanceSleepDto,
    nullable: true,
    description:
      'Set while the state is `asleep`, and while it is woken: then the state is `preparing`. Null otherwise.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  asleep: StackInstanceSleepDto | null;

  @ApiProperty({
    type: Date,
    nullable: true,
    description:
      'When it falls asleep if nobody visits it before. Null when it does not by itself.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  fallsAsleepAt: Date | null;

  @ApiProperty({
    description: 'True while it waits for a server with room for it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  waitingForRoom: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'What went wrong, or needs looking at.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  lastError: string | null;

  @ApiProperty({
    type: [StackInstanceAddressDto],
    nullable: true,
    description:
      'Where its components answer from outside. Null while that is not known.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  addresses: StackInstanceAddressDto[] | null;

  @ApiProperty({ type: StackInstanceOriginDto })
  @Sensitivity(Sensitivity.PUBLIC)
  origin: StackInstanceOriginDto;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The key it was asked for with. Null when none was given.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  originKey: string | null;

  @ApiProperty({
    format: 'uuid',
    type: String,
    nullable: true,
    description: 'The user who asked for it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  requestedBy: string | null;

  @ApiProperty({
    type: [StackInstanceVersionDto],
    description:
      'The components that do not run what the stack ran when it was copied.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  versions: StackInstanceVersionDto[];

  @ApiProperty({
    type: InstanceNetworkShownDto,
    description:
      'What it can reach. As it was made, or closed once data of the original was asked for in it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  network: InstanceNetworkShownDto;

  @ApiProperty({
    description:
      'False when anybody can open its addresses, without signing in: say so next to them.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  signIn: boolean;

  @ApiProperty({
    type: [String],
    description:
      'What it shares with its stack, and anybody who opens it uses through it. Only when `signIn` is false: say it next to the addresses.',
    example: ['"mail" of the original'],
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  usedByAnybody: string[];

  @ApiProperty({ type: Date })
  @Sensitivity(Sensitivity.PUBLIC)
  createdAt: Date;

  @ApiProperty({
    type: Date,
    description:
      'Its own end: it goes away by itself then, or at `goesAwayAt` when that is earlier.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  expiresAt: Date;

  @ApiProperty({
    type: Date,
    description:
      'When it goes away by itself. Earlier than `expiresAt` once its pull request is closed, when the previews of the stack remove it a while after that.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  goesAwayAt: Date;

  @ApiProperty({
    type: Date,
    nullable: true,
    description:
      'The latest end it can be given. Null once it is being removed.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  latestExpiry: Date | null;

  @ApiProperty({
    type: StackInstanceRealDataDto,
    nullable: true,
    description:
      'Set once the data of the original was asked for in it. From then on it reaches nothing outside itself. Null for one that never had any.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  realData: StackInstanceRealDataDto | null;

  @ApiProperty({ type: Date, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  removalAskedAt: Date | null;

  @ApiProperty({ type: Date, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  removedAt: Date | null;

  @ApiProperty({
    type: [StackInstanceRemainDto],
    description: 'What is still there after its removal was tried.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  remains: StackInstanceRemainDto[];

  @ApiProperty({
    type: InstanceLastBackupDto,
    nullable: true,
    description:
      'The last backup its removal waits for. Null when it waits for none.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  lastBackup: InstanceLastBackupDto | null;
}

export class CreatedStackInstanceDto extends StackInstanceDto {
  @ApiProperty({
    description: 'False when this `originKey` had one already, and it is this.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  created: boolean;

  @ApiProperty({
    type: [String],
    description:
      'What the flui.yaml of the commit may set for previews and was left out, and what the stack says of its instances and does not hold for this one, and why.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];
}

export class StackInstanceAttemptDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  operationId: string;

  @ApiProperty({ enum: OperationStatus })
  @Sensitivity(Sensitivity.PUBLIC)
  status: OperationStatus;

  @ApiProperty({ minimum: 0, maximum: 100 })
  @Sensitivity(Sensitivity.PUBLIC)
  progress: number;

  @ApiProperty({
    type: [String],
    description: 'The components that do not run yet.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  waitingFor: string[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'What went wrong and Flui is trying again.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  trouble: string | null;

  @ApiProperty({ type: String, nullable: true })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  error: string | null;
}

export class StackInstanceComponentDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string;

  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string;

  @ApiProperty({ enum: ApplicationStatus })
  @Sensitivity(Sensitivity.PUBLIC)
  status: ApplicationStatus;
}

export class StackInstanceDetailDto extends StackInstanceDto {
  @ApiProperty({
    type: StackInstanceAttemptDto,
    nullable: true,
    description:
      'How bringing it to what is wanted goes, or went. Null until that begins.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  attempt: StackInstanceAttemptDto | null;

  @ApiProperty({ type: [StackInstanceComponentDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  components: StackInstanceComponentDto[];

  @ApiProperty({ type: StackInstanceDataDto })
  @Sensitivity(Sensitivity.PUBLIC)
  data: StackInstanceDataDto;

  @ApiProperty({
    type: [WaitingBackupDto],
    description:
      'For one that stopped before the data it was asked with got in: the new backups that were taken for it meanwhile. Trying it again, or bringing it to other versions, loads them as they were then: say when they were taken before either. Empty when there is none, once the data is in, and for whoever may not copy that data.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  newBackups: WaitingBackupDto[];
}
