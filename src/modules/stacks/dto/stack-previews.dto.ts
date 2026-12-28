import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import {
  CopyPlanNeededDto,
  CopyPlanToConfirmDto,
  CopyPlanVariableDto,
} from './stack-copy.dto';
import {
  PREVIEW_NOTE_CODES,
  type PreviewNoteCode,
} from '../previews/preview-notes.core';
import { ON_FORCE_PUSH } from '../previews/stack-previews.core';
import { CopyBlockedDto } from './stack-instance-response.dto';

export const DELIVERIES = ['push', 'pull-request'] as const;
export const PREVIEW_WORKFLOW_STATES = [
  'installed',
  'missing',
  'not_possible',
] as const;
export const PREVIEW_STATES = [
  'watched',
  'building',
  'waiting',
  'stopped',
  'closed',
  'not_followed',
] as const;

const SWITCH = {
  create:
    'Make a temporary instance when a pull request is opened. One opened before this was turned on gets its own at its next commit.',
  update: 'Bring the instance of a pull request to every new commit.',
  remove:
    'Remove the instance of a pull request, with the data inside it, when that is closed or merged.',
  recreate: 'Make the instance again when a closed pull request is reopened.',
  comment:
    'Keep one comment on each pull request that has an instance, or is about to: how it is, its addresses, its commit and when it ends. Also the status of the commit, when the GitHub App has that permission. Whoever can read the repository can read it.',
};
const HOURS =
  'How long each instance lasts, in hours, within the limits of the project. As any other temporary instance when left out.';
const REMOVE_AFTER =
  'How many hours after its pull request is closed or merged `remove` leaves the instance there, counted from when GitHub says it was closed. Null or 0: at once. When saving, left out keeps the wait there is, unless `remove` is turned off. One reopened before then keeps its instance. It never makes an instance last longer than it would otherwise, and it needs `remove`.';
const LAST_BACKUP =
  'Back up the PostgreSQL and MariaDB databases of the instance of a pull request before Flui removes it by itself: once that is closed, or at the end of the instance. Each backup goes where those of the original database go, is kept 30 days and holds nothing else of the instance. Nothing is removed until it is stored: when it cannot be made the instance stays, says why, and waits for somebody. An instance with data of the original that is not anonymized, or with a key of the original, with code of another repository, without such a database, or that never became ready is removed without one. An instance that is asleep is woken once for it. When saving, left out keeps what is set, unless everything else is turned off. It needs one of the switches above. Each backup may take up to 20 GB for 30 days, and nothing limits their sum over many pull requests.';
const CLUSTER = 'The cluster they run on. The one of the stack when left out.';

const ON_FORCE_PUSH_MEANS =
  'What becomes of the data in an instance when the history of its pull request is rewritten, so that its last commit no longer comes after the one that runs. `keep`: it stays, and the new commit runs on it. `recreate`: it is thrown away and made again, sample data included, even after a release that may have left it half changed. An instance given data of the original always keeps it, and so does one when GitHub cannot say whether the history was rewritten: `note` says so.';

export class PreviewToRemoveDto {
  @ApiProperty({ example: 'acme/shop' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  repository: string;

  @ApiProperty({ description: 'The number of the pull request.' })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsInt()
  @Min(1)
  number: number;
}

/** Replaces them all: a switch left out is off. Only `removeAfterHours` and `lastBackup` stay as they are when left out. */
export class SetStackPreviewsDto {
  @ApiPropertyOptional({ description: SWITCH.create, default: false })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  create?: boolean;

  @ApiPropertyOptional({ description: SWITCH.update, default: false })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  update?: boolean;

  @ApiPropertyOptional({ description: SWITCH.remove, default: false })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  remove?: boolean;

  @ApiPropertyOptional({ description: SWITCH.recreate, default: false })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  recreate?: boolean;

  @ApiPropertyOptional({ description: SWITCH.comment, default: false })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  comment?: boolean;

  @ApiPropertyOptional({ description: HOURS, minimum: 1 })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(8760)
  hours?: number;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description: REMOVE_AFTER,
    minimum: 0,
    maximum: 8760,
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(8760)
  removeAfterHours?: number | null;

  @ApiPropertyOptional({ description: LAST_BACKUP })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  lastBackup?: boolean;

  @ApiPropertyOptional({ format: 'uuid', description: CLUSTER })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsUUID()
  clusterId?: string;

  @ApiPropertyOptional({
    enum: ON_FORCE_PUSH,
    default: 'keep',
    description: ON_FORCE_PUSH_MEANS,
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsIn(ON_FORCE_PUSH)
  onForcePush?: (typeof ON_FORCE_PUSH)[number];

  @ApiPropertyOptional({
    type: [String],
    description:
      'Components to set previews up for: Flui adds a workflow and its secrets to the repository of each. `plan` shows the file first. One that has it already gets the current one.',
    example: ['api'],
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  setUp?: string[];

  @ApiPropertyOptional({
    type: [String],
    description:
      'Components whose workflow and secrets Flui takes out of their repository.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  takeAway?: string[];

  @ApiPropertyOptional({
    enum: DELIVERIES,
    default: 'push',
    description:
      'How the workflow gets into the repository: committed to its default branch, or proposed there in a pull request. Nothing is built until a proposed one is merged.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsIn(DELIVERIES)
  delivery?: (typeof DELIVERIES)[number];

  @ApiPropertyOptional({
    type: [PreviewToRemoveDto],
    description:
      'The pull requests of `removesNow` in the plan somebody agreed to. When saving would remove the instance of another one as well, or GitHub does not say which it would, nothing is changed and the answer is 409 with the code `STACK_PREVIEWS_REMOVE_MORE`. Left out, nothing is compared.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => PreviewToRemoveDto)
  removes?: PreviewToRemoveDto[];
}

export class AskPreviewDto {
  @ApiProperty({ example: 42, description: 'The number of the pull request.' })
  @Sensitivity(Sensitivity.PUBLIC)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(999_999_999)
  number: number;

  @ApiPropertyOptional({
    example: 'acme/shop',
    description:
      'Its repository. Needed when the stack has previews set up in more than one.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  @IsOptional()
  @IsString()
  @MaxLength(255)
  repository?: string;
}

class PreviewSwitchesDto {
  @ApiProperty({ description: SWITCH.create })
  @Sensitivity(Sensitivity.PUBLIC)
  create: boolean;

  @ApiProperty({ description: SWITCH.update })
  @Sensitivity(Sensitivity.PUBLIC)
  update: boolean;

  @ApiProperty({ description: SWITCH.remove })
  @Sensitivity(Sensitivity.PUBLIC)
  remove: boolean;

  @ApiProperty({ description: SWITCH.recreate })
  @Sensitivity(Sensitivity.PUBLIC)
  recreate: boolean;

  @ApiProperty({ description: SWITCH.comment })
  @Sensitivity(Sensitivity.PUBLIC)
  comment: boolean;

  @ApiProperty({ type: Number, nullable: true, description: HOURS })
  @Sensitivity(Sensitivity.PUBLIC)
  hours: number | null;

  @ApiProperty({ type: Number, nullable: true, description: REMOVE_AFTER })
  @Sensitivity(Sensitivity.PUBLIC)
  removeAfterHours: number | null;

  @ApiProperty({ description: LAST_BACKUP })
  @Sensitivity(Sensitivity.PUBLIC)
  lastBackup: boolean;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: CLUSTER,
  })
  @Sensitivity(Sensitivity.PUBLIC)
  clusterId: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Who saved them last with something on: what Flui does by itself is done in their name.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  actsAs: string | null;

  @ApiProperty({ enum: ON_FORCE_PUSH, description: ON_FORCE_PUSH_MEANS })
  @Sensitivity(Sensitivity.PUBLIC)
  onForcePush: (typeof ON_FORCE_PUSH)[number];
}

export class PreviewComponentDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string;

  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  component: string;

  @ApiProperty({
    enum: PREVIEW_WORKFLOW_STATES,
    description:
      '`installed`: Flui can build its pull requests. `missing`: it has to be set up first. `not_possible`: it is not built from a repository Flui is connected to.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  workflow: (typeof PREVIEW_WORKFLOW_STATES)[number];

  @ApiProperty({ type: String, nullable: true, example: 'acme/shop' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  repository: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Why it is not `installed`.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  reason: string | null;
}

export class PreviewPullRequestDto {
  @ApiProperty({ example: 'acme/shop' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  repository: string;

  @ApiProperty({ example: 42 })
  @Sensitivity(Sensitivity.PUBLIC)
  number: number;

  @ApiProperty({ description: 'Its commits come from another repository.' })
  @Sensitivity(Sensitivity.PUBLIC)
  fork: boolean;

  @ApiProperty({ description: 'Its last commit, when Flui looked.' })
  @Sensitivity(Sensitivity.PUBLIC)
  commit: string;

  @ApiProperty({
    enum: PREVIEW_STATES,
    description:
      '`watched`: nothing to do now. `building`: its last commit is being built. `waiting`: something stands in the way, and Flui looks again by itself. `stopped`: this commit does not go on; another commit starts over, or somebody asks again. `closed`: the pull request is. `not_followed`: previews are no longer set up in its repository, so Flui does not see what becomes of it; its instance, if it has one, goes away at its end.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  state: (typeof PREVIEW_STATES)[number];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'In words, what stands in the way.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  note: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The temporary instance there is for it now.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  instanceId: string | null;

  @ApiProperty({
    type: Date,
    nullable: true,
    description:
      'When that instance goes away by itself, with the data in it: at its own end, or earlier once the pull request is closed and the settings remove it then. Null without an instance.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  goesAwayAt: Date | null;
}

export class ForkPreviewsDto {
  @ApiProperty({ format: 'uuid', description: 'The only cluster they run on.' })
  @Sensitivity(Sensitivity.PUBLIC)
  clusterId: string;

  @ApiProperty({
    format: 'uuid',
    description:
      'The administrator who allowed it: what Flui does by itself for them is done in their name.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  by: string;

  @ApiProperty({ format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  at: string;
}

export class StackPreviewsDto extends PreviewSwitchesDto {
  @ApiProperty({
    type: ForkPreviewsDto,
    nullable: true,
    description:
      'Pull requests that come from other repositories. Null: none is built or run. Once an administrator of Flui allows them, the switches above count for them too.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  forks: ForkPreviewsDto | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'What keeps Flui from doing what is on: who it is done for, or a repository GitHub no longer answers for or lets it write in. Null while all is well.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  problem: string | null;

  @ApiProperty({
    type: [PreviewComponentDto],
    description: 'The applications of the stack you may read.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  components: PreviewComponentDto[];

  @ApiProperty({
    type: [PreviewPullRequestDto],
    description:
      'The pull requests Flui follows or followed for this stack, newest first.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  pullRequests: PreviewPullRequestDto[];
}

export class PreviewWorkflowChangeDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  component: string;

  @ApiProperty({ example: 'acme/shop' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  repository: string;

  @ApiProperty({ example: 'main' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  branch: string;

  @ApiProperty({ example: '.github/workflows/preview-flui-api.yml' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  path: string;

  @ApiProperty({
    type: [String],
    description: 'The names of the secrets of the repository it goes with.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  secrets: string[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The whole file, when it is added.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  workflowYaml: string | null;
}

export class PreviewRemovedNowDto {
  @ApiProperty({ example: 'acme/shop' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  repository: string;

  @ApiProperty({ description: 'The number of the pull request.' })
  @Sensitivity(Sensitivity.PUBLIC)
  number: number;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Null when you may not read the instance.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  instanceId: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'Shop (k3x9q2)',
    description: 'Null when you may not read the instance.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  name: string | null;

  @ApiProperty({
    type: Boolean,
    nullable: true,
    description:
      'Its PostgreSQL and MariaDB databases are backed up first, and it goes once they are stored. Null when you may not read the instance.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  backedUp: boolean | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Why they are not, and whether it then goes at once or stays until somebody chooses. Null when they are, when `lastBackup` is off, and when you may not read the instance.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notBackedUpBecause: string | null;
}

export class PreviewNoteDto {
  @ApiProperty({
    enum: PREVIEW_NOTE_CODES,
    enumName: 'PreviewNoteCode',
    description:
      'What it is about, whatever its words. `left_behind`: an instance stays where previews are not set up any more. `removes_now`: instances go once this is saved. `closed_unknown`: GitHub did not say whether some go too. `no_last_backup`: none can be made as things are. `last_backups`: what they hold, and what goes without one. `not_checked`: Flui could not tell now what an instance would be. `uses_original`: whoever opens an instance uses something of the original through it. `open_to_anybody`: the instances ask for no sign-in. `values_readable`: whoever can open a pull request can read values of the stack. `code_runs`: they can run code in the instance, and it takes none. `addresses_left_out`: variables that lead outside the stack are left out. `comments_readable`: who can read the comments. `comments_open`: the same, and anybody can open the addresses in them. `history_data_lost`: data is thrown away when a history is rewritten. `build_minutes`: whose minutes the builds use. `forks_allowed` and `forks_not_built`: what becomes of pull requests of other repositories. `in_your_name`: who Flui acts as.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  code: PreviewNoteCode;

  @ApiProperty({ description: 'The same words as in `notes`.' })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  message: string;
}

export class StackPreviewsPlanDto extends PreviewSwitchesDto {
  @ApiProperty({
    type: [PreviewWorkflowChangeDto],
    description: 'What Flui would add to the repositories.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  adds: PreviewWorkflowChangeDto[];

  @ApiProperty({
    type: [PreviewWorkflowChangeDto],
    description: 'What Flui would take out of them.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  takesAway: PreviewWorkflowChangeDto[];

  @ApiProperty({
    type: [CopyBlockedDto],
    description: 'Why saving this would be refused. Empty when it would not.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  blocked: CopyBlockedDto[];

  @ApiProperty({
    type: [CopyPlanVariableDto],
    description:
      'Variables every instance takes from the stack as they are. Whoever can open a pull request in the repository can read them. The value is never here.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  copiedAsIs: CopyPlanVariableDto[];

  @ApiProperty({
    type: [CopyPlanToConfirmDto],
    description:
      'Addresses outside the stack. The instances go without those that are variables.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  toConfirm: CopyPlanToConfirmDto[];

  @ApiProperty({
    type: [CopyPlanNeededDto],
    description:
      'Values the instances go without. `environments.preview` of the flui.yaml can give them one.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  needed: CopyPlanNeededDto[];

  @ApiProperty({ type: [String] })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];

  @ApiProperty({
    type: [PreviewNoteDto],
    description: '`notes` in the same order, each with a code.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  noted: PreviewNoteDto[];

  @ApiProperty({
    type: [PreviewRemovedNowDto],
    nullable: true,
    description:
      'The instances that go away once this is saved, because their pull request is closed already or, when last backups are turned off, because their end has come and nothing else kept them. The data goes with them, but for the databases of those with `backedUp`. Empty when none does. Null when GitHub did not say which: `notes` tells it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  removesNow: PreviewRemovedNowDto[] | null;
}

export class PreviewWorkflowDoneDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  component: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The pull request that proposes the change. It counts once somebody merges it.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  pullRequestUrl: string | null;

  @ApiProperty({
    type: [String],
    description:
      'What Flui could not take out of the repository, which it no longer reaches.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  left: string[];
}

export class SavedStackPreviewsDto extends StackPreviewsDto {
  @ApiProperty({
    type: [PreviewWorkflowDoneDto],
    description: 'What was done in the repositories by this request.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  changed: PreviewWorkflowDoneDto[];

  @ApiProperty({
    type: [String],
    description:
      'What to know about the instances there are now, such as those saving this removed at once because their pull request is closed already.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];

  @ApiProperty({
    type: [PreviewNoteDto],
    description: '`notes` in the same order, each with a code.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  noted: PreviewNoteDto[];

  @ApiProperty({
    type: [PreviewRemovedNowDto],
    nullable: true,
    description:
      'The instances that go away once this is saved, because their pull request is closed already or, when last backups are turned off, because their end has come and nothing else kept them. The data goes with them, but for the databases of those with `backedUp`. Empty when none does. Null when GitHub did not say which: `notes` tells it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  removesNow: PreviewRemovedNowDto[] | null;
}
