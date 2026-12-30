import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { ActionCycle } from '../../action-cycle/action-cycle.decorator';
import { type RisksOf, risk } from '../../action-cycle/action-risks.core';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import {
  PromoteApplicationDto,
  PromotionPreviewDto,
  PromotionQueryDto,
} from '../dto/application-promotion.dto';
import { AppAccessGuard, AppAction } from '../guards/app-access.guard';
import { ApplicationPromotionService } from '../promotion/application-promotion.service';

const CONSEQUENCE =
  'The running version is replaced by the exact image the other application ran. Variables, secrets, settings, volumes and data stay as they are. If the image does not work here, the application is down until it is rolled back.';

const comesBuilt = (body: unknown): boolean =>
  !!(body as PromoteApplicationDto | null)?.acceptUnknownBuildValues;

const promotionRisks: RisksOf = (body) => [
  risk(
    'version_replaced',
    'It replaces the version that runs. If it does not work here, the application is down.',
  ),
  ...(comesBuilt(body)
    ? [
        risk(
          'build_values_unknown',
          'Addresses or keys it was built with may come along: Flui cannot tell.',
        ),
      ]
    : []),
];

@ApiTags('Applications')
@ApiBearerAuth()
@Controller('applications/:id/promote/:sourceId')
@UseGuards(AppAccessGuard)
export class ApplicationPromotionController {
  constructor(private readonly promotions: ApplicationPromotionService) {}

  @Get()
  @ApiOperation({
    summary: 'See what promoting a version of another application would do',
    description:
      'Changes nothing. Says which exact image would be released here, why it cannot be, what a person has to accept first, and what stays different between the two applications.',
  })
  @ApiParam({ name: 'id', description: 'Application that would receive it' })
  @ApiParam({
    name: 'sourceId',
    description:
      'Application the version comes from, in any project. It may be in a temporary instance of the stack of the one that receives it',
  })
  @ApiResponse({ status: 200, type: PromotionPreviewDto })
  @ApiResponse({ status: 404, description: 'Application not found' })
  preview(
    @Req() req: Request,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('sourceId', ParseUUIDPipe) sourceId: string,
    @Query() { revisionNumber }: PromotionQueryDto,
  ): Promise<PromotionPreviewDto> {
    return this.promotions.preview(
      req.user as AuthenticatedUser,
      id,
      sourceId,
      revisionNumber,
    );
  }

  @Post()
  @AppAction(IAM_PERMISSION.APP_DEPLOY)
  @ActionCycle({
    action: 'POST /applications/:id/promote/:sourceId',
    risks: promotionRisks,
    bind: ['id', 'sourceId'],
    sentence:
      'release on application {id} the image application {sourceId} ran, whenever it asks',
    consequence: CONSEQUENCE,
    outcome: 'operation',
    everyTime: {
      asks: comesBuilt,
      consequence: `${CONSEQUENCE} Flui does not know whether the image holds values it was built with, such as addresses or keys: if it does, they come along.`,
    },
  })
  @ApiOperation({
    summary: 'Promote a version of another application',
    description:
      'Releases here, without building, the exact image another application ran. An ordinary release: it is in the history, says where it came from and can be rolled back. Only the image goes over. A version tried in a temporary instance goes one component at a time, and `alsoToRelease` of the preview lists the ones left.',
  })
  @ApiParam({ name: 'id', description: 'Application that receives it' })
  @ApiParam({
    name: 'sourceId',
    description:
      'Application the version comes from, in any project. It may be in a temporary instance of the stack of the one that receives it',
  })
  @ApiResponse({ status: 201, description: 'Deploy job queued' })
  @ApiResponse({
    status: 403,
    description: 'Releasing the source application is needed too',
  })
  @ApiResponse({ status: 404, description: 'Application not found' })
  @ApiResponse({
    status: 409,
    description:
      'It cannot be promoted, something has to be accepted first, or a newer release came first. `code` and `message` say which.',
  })
  promote(
    @Req() req: Request,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('sourceId', ParseUUIDPipe) sourceId: string,
    @Body() dto: PromoteApplicationDto,
  ) {
    return this.promotions.promote(
      req.user as AuthenticatedUser,
      id,
      sourceId,
      dto,
    );
  }
}
