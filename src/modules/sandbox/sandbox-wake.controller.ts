import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { Public } from '../auth/decorators/public.decorator';
import {
  SandboxSpaceAddressDto,
  SandboxSpaceStateDto,
} from './dto/sandbox-wake.dto';
import { SandboxSleepService } from './services/sandbox-sleep.service';

/**
 * Asked by the page a trial application answers with while nothing of it runs.
 * Open on purpose: the address is all it takes, and it says and does no more
 * than that page shows to anyone who opens it.
 */
@ApiTags('Sandbox')
@Controller('sandbox/spaces')
@UseGuards(ThrottlerGuard)
@Throttle({ default: { ttl: 60_000, limit: 600 } })
export class SandboxWakeController {
  constructor(private readonly sleep: SandboxSleepService) {}

  @Get('state')
  @Public()
  @ApiOperation({
    summary: 'Whether the trial space behind an address is asleep',
    description:
      'An address that belongs to no trial space answers `awake`, the same as one that runs.',
  })
  @ApiResponse({ status: 200, type: SandboxSpaceStateDto })
  async state(
    @Query() { host }: SandboxSpaceAddressDto,
  ): Promise<SandboxSpaceStateDto> {
    return { state: await this.sleep.stateOf(host) };
  }

  @Post('wake')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Start a sleeping trial space again, by the address of one of its applications',
    description:
      'Does nothing to a space that is not asleep. Refused with 403 once the trial is over or suspended.',
  })
  @ApiResponse({ status: 200, type: SandboxSpaceStateDto })
  async wake(
    @Body() { host }: SandboxSpaceAddressDto,
  ): Promise<SandboxSpaceStateDto> {
    return { state: await this.sleep.wakeAt(host) };
  }
}
