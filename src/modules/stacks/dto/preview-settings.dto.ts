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
import { DATA_CHECKED } from './stack-instance-request.dto';
import { ON_FORCE_PUSH } from '../previews/stack-previews.core';

export const DELIVERIES = ['push', 'pull-request'] as const;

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
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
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
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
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
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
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
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  repository?: string;

  @ApiPropertyOptional({ description: DATA_CHECKED })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  dataChecked?: boolean;
}

export class PreviewSwitchesDto {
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
