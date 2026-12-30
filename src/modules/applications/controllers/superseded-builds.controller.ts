import { Controller, Get, Query, Req } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { SupersededBuildDto } from '../dto/superseded-build.dto';
import { SupersededBuildsService } from '../services/superseded-builds.service';

@ApiTags('Applications')
@ApiBearerAuth()
@Controller('applications/superseded-builds')
export class SupersededBuildsController {
  constructor(private readonly superseded: SupersededBuildsService) {}

  @Get()
  @ApiOperation({
    summary: 'Applications that run an older build than the newest one',
    description:
      'Among the applications you can see that release every new build of their branch, those that run something else. Nothing is changed: deploy the application again to bring it to the newest build.',
  })
  @ApiQuery({ name: 'clusterId', required: false })
  @ApiResponse({ status: 200, type: [SupersededBuildDto] })
  list(
    @Req() req: Request,
    @Query('clusterId') clusterId?: string,
  ): Promise<SupersededBuildDto[]> {
    return this.superseded.list(req.user as AuthenticatedUser, clusterId);
  }
}
