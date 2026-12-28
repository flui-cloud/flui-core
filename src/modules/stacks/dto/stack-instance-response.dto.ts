import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { StackInstanceState } from '../core/stack-instance-state.core';
import type { InstanceDataView } from '../data/instance-data.core';
import type {
  StackInstanceOrigin,
  StackInstanceVersion,
} from '../entities/stack-instance.entity';
import type { RealDataView } from '../data/real/real-data.core';
import { DataChoiceDto } from './data-choice.dto';
import { InstanceLimitsDto } from './instance-limits.dto';
import {
  InstanceNetworkShownDto,
  PlannedNetworkDto,
} from './instance-settings.dto';
import { StackCopyPlanDto } from './stack-copy.dto';
import { VERSION_SOURCES } from './stack-copy-request.dto';
import {
  InstanceLastBackupDto,
  PlannedLastBackupDto,
} from './stack-last-backup.dto';

export class CopyBlockedDto {
  @ApiProperty({
    description: 'The code the request itself would be refused with.',
    example: 'STACK_INSTANCE_LIMIT',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  code: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  message: string;
}

export class CopyNeedDto {
  @ApiProperty({ description: 'CPU it holds, in thousandths of a core.' })
  @Sensitivity(Sensitivity.PUBLIC)
  cpuMillicores: number;

  @ApiProperty({ description: 'The most memory it may reach, in MiB.' })
  @Sensitivity(Sensitivity.PUBLIC)
  memoryMi: number;

  @ApiProperty({ description: 'The sizes of its volumes together, in MiB.' })
  @Sensitivity(Sensitivity.PUBLIC)
  storageMi: number;
}

export class CountedInstancesDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  stack: number;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  project: number;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  installation: number;
}

/** What asking for a temporary instance now would make. Nothing is made or held by it. */
export class StackInstancePlanDto extends StackCopyPlanDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  clusterId: string;

  @ApiProperty({ type: Date, description: 'When it would go away by itself.' })
  @Sensitivity(Sensitivity.PUBLIC)
  expiresAt: Date;

  @ApiProperty({
    type: InstanceLimitsDto,
    description: 'The limits of this project.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  limits: InstanceLimitsDto;

  @ApiProperty({
    type: CountedInstancesDto,
    description: 'The temporary instances there are now, which count.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  counted: CountedInstancesDto;

  @ApiProperty({ type: CopyNeedDto })
  @Sensitivity(Sensitivity.PUBLIC)
  need: CopyNeedDto;

  @ApiProperty({
    enum: ['now', 'new_server', 'none'],
    nullable: true,
    description:
      '`now`: there is room. `new_server`: it would wait for a server to be added. `none`: there is none. Null when Flui could not tell.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  room: 'now' | 'new_server' | 'none' | null;

  @ApiProperty({
    type: [CopyBlockedDto],
    description:
      'What stands in the way besides the stack itself: limits, room, the cluster, a version that is not built.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  blocked: CopyBlockedDto[];

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'The instance `originKey` already belongs to: asking gives that one back as it is, whatever the limits, and makes nothing.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  existingInstanceId: string | null;

  @ApiProperty({
    type: PlannedNetworkDto,
    description: 'What it could reach. Fixed once it is made.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  network: PlannedNetworkDto;

  @ApiProperty({
    description:
      'False when anybody could open its addresses, without signing in.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  signIn: boolean;

  @ApiProperty({
    type: [String],
    description:
      'What it shares with its stack, and anybody who opened it would use through it. Only when `signIn` is false: say it before asking for one.',
    example: ['"mail" of the original'],
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  usedByAnybody: string[];
}

export class StackInstanceVersionDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  component: string;

  @ApiProperty({ enum: VERSION_SOURCES })
  @Sensitivity(Sensitivity.PUBLIC)
  from: StackInstanceVersion['from'];

  @ApiProperty({ example: 'feature/checkout' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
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
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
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
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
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
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  name: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Where to find it: a cluster, a DNS zone, a repository.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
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

export class DataCheckDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  component: string;

  @ApiProperty({ example: 'anonymize' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  step: string;
}

export class RealDatabaseDto {
  @ApiProperty({ example: 'postgres' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  name: string;

  @ApiProperty({
    type: [DataCheckDto],
    description:
      'The steps declared as anonymizing it whose own check then passed. Flui knows nothing more of what is in it. None: it counts as it is in the original.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  checkedBy: DataCheckDto[];
}

export class CopiedChoiceDto extends DataChoiceDto {
  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    description: 'With `from: backup`, when that backup was taken.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  takenAt?: string;
}

export class OriginalStoppedDto {
  @ApiProperty({ type: String, format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  since: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description:
      'It starts again by then, and later only when Flui itself is stopped, until Flui is back, or for an application that keeps files, until its last program has closed.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  until: string;
}

export class StackInstanceRealDataDto {
  @ApiProperty({ type: String, format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  askedAt: string;

  @ApiProperty({
    type: [CopiedChoiceDto],
    description:
      'Of every part whose data could be copied, whether it was: `copy`, or `empty` for one that started empty. Empty for a copy made before there was a choice.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  choices: CopiedChoiceDto[];

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  copiedAt: string | null;

  @ApiProperty({
    enum: [
      'waiting',
      'copying',
      'preparing',
      'ready',
      'clearing',
      'cleared',
      'saved',
      'gone',
    ],
    description:
      '`waiting`: not begun. `copying`, `preparing`: only databases run. `ready`: the copy runs on it. `clearing`: it could not be made ready and is being removed, so some may still be there. `cleared`: it was removed, and nothing of the copy runs. `saved`: other data took its place, and what was saved of the copy is still in it. `gone`: other data took its place, and nothing of the copy is left.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  state: RealDataView['state'];

  @ApiProperty({
    description:
      'What was saved before an update has data of the original in it, whatever runs now, or a save that did not end left part of it. It goes with the instance, and a part also when the data is created again.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  saved: boolean;

  @ApiProperty({ type: [RealDatabaseDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  databases: RealDatabaseDto[];

  @ApiProperty({
    description:
      'True while no step declared as anonymizing passed its check on some of the data in it: names and addresses of people may be there as they are in the original.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  notAnonymized: boolean;

  @ApiProperty({
    type: OriginalStoppedDto,
    nullable: true,
    description:
      'The original is stopped for this copy now, and starts again by itself. Null when it is not.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  originalStopped: OriginalStoppedDto | null;
}

export class StackInstanceDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  id: string;

  @ApiProperty({ example: 'Shop (k3x9q2)' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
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
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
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
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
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
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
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
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  name: string;

  @ApiProperty({ enum: ApplicationStatus })
  @Sensitivity(Sensitivity.PUBLIC)
  status: ApplicationStatus;
}

export class StackInstanceDataStepDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  component: string;

  @ApiProperty({ example: 'migrate' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  name: string;

  @ApiProperty({
    enum: ['step', 'verify', 'save', 'restore', 'copy', 'definitions'],
    description:
      '`step`: one of the `init` steps of flui.yaml. `verify`: the check of one. `save` and `restore`: Flui keeping what is on one volume, and putting it back. `copy`: Flui filling one from the original. `definitions`: Flui setting up a broker as the original is, or opening an empty secrets store; `log` says what came along and what did not.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  what: InstanceDataView['steps'][number]['what'];

  @ApiProperty({
    enum: ['empty', 'restored', 'update'],
    nullable: true,
    description: 'When flui.yaml says the step runs.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  on: InstanceDataView['steps'][number]['on'];

  @ApiProperty({ enum: ['starting', 'running', 'done', 'failed'] })
  @Sensitivity(Sensitivity.PUBLIC)
  state: InstanceDataView['steps'][number]['state'];

  @ApiProperty({ description: 'Its failure stops nothing.' })
  @Sensitivity(Sensitivity.PUBLIC)
  optional: boolean;

  @ApiProperty({ type: String, format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  startedAt: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  endedAt: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Why it failed.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  reason: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The end of what it printed, without the secrets Flui knows of the instance. Null for whoever may not read the logs of the application. What a step printed while it prepared data of the original is replaced by a sentence that says why, until that data is ready.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  log: string | null;
}

export class StackInstanceDataDto {
  @ApiProperty({
    type: [StackInstanceDataStepDto],
    description: 'What was run on its data, the oldest first.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  steps: StackInstanceDataStepDto[];

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'When all its data was saved, for `data/restore`. Null when nothing is saved.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  savedAt: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 4,
    description:
      'About how many minutes everything is stopped while its data is saved, every volume and reading it again included. Measured before anything stops, and kept for the next time. Above 60 the save is refused, with nothing stopped. Null before it was first measured, and once its data was made again.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  saveMinutes: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 3,
    description:
      'About how many minutes everything is stopped while what was saved is put back. Null when nothing is saved.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  restoreMinutes: number | null;

  @ApiProperty({
    type: [String],
    example: [
      'What "cache" has is in memory only. It is not saved, and goes each time it stops.',
    ],
    description:
      'What `saveData` does not save and `data/restore` does not change, each in a sentence. Show it before either. Whether some files have extended attributes, access lists or capabilities, which are not kept, is found out before the first save stops anything: until then one sentence says that it is not checked yet.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notKept: string[];

  @ApiProperty({
    type: [String],
    description: 'Steps that were left out, and why.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];
}

export class WaitingBackupDto {
  @ApiProperty({ example: 'postgres' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  component: string;

  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  artifactId: string;

  @ApiProperty({ type: String, format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  takenAt: string;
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

export class InstanceRemovalItemDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  id: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  name: string;
}

export class InstanceRemovalDatabaseDto extends InstanceRemovalItemDto {
  @ApiProperty({ type: String, nullable: true, example: 'postgres' })
  @Sensitivity(Sensitivity.PUBLIC)
  engine: string | null;
}

export class InstanceRemovalVolumeDto {
  @ApiProperty({ example: 'data' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  name: string;

  @ApiProperty({ example: 'postgres' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  applicationName: string;

  @ApiProperty({ example: '10 GiB' })
  @Sensitivity(Sensitivity.PUBLIC)
  sizeLabel: string;
}

export class StackInstanceRemovalPreviewDto {
  @ApiProperty({ type: [InstanceRemovalItemDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  applications: InstanceRemovalItemDto[];

  @ApiProperty({ type: [InstanceRemovalDatabaseDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  databases: InstanceRemovalDatabaseDto[];

  @ApiProperty({ type: [InstanceRemovalVolumeDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  volumes: InstanceRemovalVolumeDto[];

  @ApiProperty({ example: 10737418240 })
  @Sensitivity(Sensitivity.PUBLIC)
  totalBytes: number;

  @ApiProperty({ example: '10 GiB' })
  @Sensitivity(Sensitivity.PUBLIC)
  totalLabel: string;

  @ApiProperty({
    description:
      'False when the cluster could not be read: no volumes then means "not known", never "no data".',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  volumesKnown: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'What to say before removing it. Null when nothing it holds can be lost.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  dataWarning: string | null;

  @ApiProperty({
    type: PlannedLastBackupDto,
    description:
      'What removing it with `lastBackup: true` would keep. It is not done unless asked for.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  lastBackup: PlannedLastBackupDto;

  @ApiProperty({ type: [String] })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];
}
