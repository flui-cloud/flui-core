import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, Matches, Min } from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import {
  PROMOTION_WARNING_CODES,
  PromotionWarningCode,
} from '../promotion/promotion.core';

const VERSION =
  'Version of the source application to promote, by its revision number. The one in use when left out.';

export class PromotionQueryDto {
  @ApiPropertyOptional({ example: 7, description: VERSION })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Sensitivity(Sensitivity.PUBLIC)
  revisionNumber?: number;
}

export class PromoteApplicationDto {
  @ApiPropertyOptional({ example: 7, description: VERSION })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Sensitivity(Sensitivity.PUBLIC)
  revisionNumber?: number;

  @ApiPropertyOptional({
    description:
      'Digest (sha256:...) the preview showed. The promotion is refused when the version is another image by now.',
  })
  @IsOptional()
  @Matches(/^sha256:[0-9a-f]{64}$/)
  @Sensitivity(Sensitivity.PUBLIC)
  digest?: string;

  @ApiPropertyOptional({
    description:
      'Promote even though Flui does not know whether the image holds values it was built with. Needed only when the preview has a `confirmation`.',
  })
  @IsOptional()
  @IsBoolean()
  @Sensitivity(Sensitivity.PUBLIC)
  acceptUnknownBuildValues?: boolean;
}

export class PromotionNoticeDto {
  @ApiProperty({
    example: 'BUILD_VALUES',
    description: 'Stable code of the reason.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  code: string;

  @ApiProperty({ description: 'The reason, in words to show as they are.' })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  message: string;
}

export class PromotionWarningDto {
  @ApiProperty({
    enum: PROMOTION_WARNING_CODES,
    enumName: 'PromotionWarningCode',
    description:
      'What it is about, whatever its words. `OTHERS_NOT_RELEASED`: it was tried with versions of other components this release leaves behind. `RELEASE_IN_PROGRESS`: this one would take the place of another. `SAME_IMAGE`: the destination runs it already. `VARIABLES_MISSING`: the source has variables the destination does not. `REPLACED_ON_PUSH`: the next push replaces this version. `FAILED_THERE`: it did not start correctly on the source. `PORT_UNKNOWN`: the ports could not be compared. `DOWNLOAD_NOT_CHECKED`: nobody asked whether the destination can download the image. `OTHER_IMAGE_NAME`: the destination runs an image of another name. `SERVERS_NOT_COMPARED`: what the image runs on is not known to suit the servers. `SOME_SERVERS_CANNOT`: some servers cannot run it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  code: PromotionWarningCode;

  @ApiProperty({ description: 'The same words as in `warnings`.' })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  message: string;
}

export class PromotedFromDto {
  @ApiProperty({ description: 'Application the version comes from.' })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string;

  @ApiPropertyOptional({
    description:
      'Its name. Missing when you cannot see it, or it no longer exists.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  applicationName?: string;

  @ApiProperty({ description: 'Which of its revisions it was.' })
  @Sensitivity(Sensitivity.PUBLIC)
  revisionNumber: number;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Commit it was built from, when known.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  commitSha: string | null;

  @ApiProperty({ description: 'Digest (sha256:...) of the image.' })
  @Sensitivity(Sensitivity.PUBLIC)
  digest: string;

  @ApiProperty({
    enum: ['none', 'unknown'],
    description:
      'Whether the image holds values it was built with: `none`, or `unknown` when that was accepted without knowing.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  buildValues: 'none' | 'unknown';

  @ApiPropertyOptional({
    example: 'k3x9q2',
    description:
      'Code of the temporary instance it was tried in, which may be gone by now.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  temporaryInstance?: string;
}

export class AlsoToReleaseDto {
  @ApiProperty({ description: 'Application of the instance it was tried on.' })
  @Sensitivity(Sensitivity.PUBLIC)
  fromApplicationId: string;

  @ApiProperty({ description: 'Permanent application it would go to.' })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string;

  @ApiProperty({ description: 'Name of the permanent application.' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  name: string;
}

export class PromotionVersionDto {
  @ApiProperty({ type: Number, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  revisionNumber: number | null;

  @ApiProperty({ type: String, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  digest: string | null;

  @ApiProperty({ type: String, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  commitSha: string | null;
}

export class PromotionAppDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  id: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  name: string;

  @ApiProperty({
    type: PromotionVersionDto,
    nullable: true,
    description:
      'For the source, the version that would be promoted. For the destination, the one it runs now.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  version: PromotionVersionDto | null;
}

export class PromotionDifferencesDto {
  @ApiProperty({
    type: [String],
    description: 'Variables only the source has, by name.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  variablesOnlyOnSource: string[];

  @ApiProperty({
    type: [String],
    description: 'Variables only the destination has, by name.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  variablesOnlyHere: string[];

  @ApiProperty({
    type: [String],
    description: 'Other settings the two have differently.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  settings: string[];
}

export class PromotionPreviewDto {
  @ApiProperty({
    description:
      'False when there is a refusal. A `confirmation` still has to be accepted.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  possible: boolean;

  @ApiProperty({ type: PromotionAppDto })
  @Sensitivity(Sensitivity.PUBLIC)
  from: PromotionAppDto;

  @ApiProperty({ type: PromotionAppDto })
  @Sensitivity(Sensitivity.PUBLIC)
  to: PromotionAppDto;

  @ApiProperty({ type: [PromotionNoticeDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  refusals: PromotionNoticeDto[];

  @ApiProperty({
    type: PromotionNoticeDto,
    nullable: true,
    description:
      'What a person has to accept first, with `acceptUnknownBuildValues`. Null when nothing.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  confirmation: PromotionNoticeDto | null;

  @ApiProperty({ type: [String] })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  warnings: string[];

  @ApiProperty({
    type: [PromotionWarningDto],
    description: 'The warnings again, each with what it is about.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  noted: PromotionWarningDto[];

  @ApiProperty({
    type: [String],
    description: 'What the destination keeps as it is now.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  keeps: string[];

  @ApiProperty({
    type: PromotionDifferencesDto,
    description:
      'What stays different between the two afterwards. Names only, never values.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  differences: PromotionDifferencesDto;

  @ApiProperty({
    type: [AlsoToReleaseDto],
    description:
      'From a temporary instance: the other components it was tried with at versions the permanent applications do not run. Each is released by a call of its own. Empty when there are none left.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  alsoToRelease: AlsoToReleaseDto[];
}
