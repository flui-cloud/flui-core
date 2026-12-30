import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator';
import { PreviewBuildReportDto } from './dto/preview-build-report.dto';
import { PreviewBuildsService } from './services/preview-builds.service';

@ApiTags('Webhooks')
@Controller('webhooks')
export class PreviewReportsController {
  constructor(private readonly builds: PreviewBuildsService) {}

  @Post('github-previews')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Receive GitHub Actions preview build notification',
    description:
      'Called by the Flui-generated preview workflow when it ends. It never starts a release. The token is worth this one report.',
  })
  @ApiHeader({
    name: 'X-Flui-Token',
    description: 'Signature of the report, made with the preview key',
    required: true,
  })
  @ApiResponse({ status: 200, description: 'Report received' })
  @ApiResponse({ status: 401, description: 'Invalid or missing token' })
  async receive(
    @Headers('x-flui-token') token: string,
    @Body() report: PreviewBuildReportDto,
  ): Promise<{ received: boolean }> {
    await this.builds.report(token, report);
    return { received: true };
  }
}
