import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import {
  AppAccessGuard,
  AppAction,
} from '../applications/guards/app-access.guard';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { DataCapabilitiesDto } from './data-capabilities.dto';
import { DataCapabilitiesService } from './data-capabilities.service';

@ApiTags('Applications')
@ApiBearerAuth()
@Controller('applications/:id/data-capabilities')
@UseGuards(AppAccessGuard)
export class DataCapabilitiesController {
  constructor(private readonly capabilities: DataCapabilitiesService) {}

  @Get()
  @AppAction(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'What can be done with the data of an application, and why not',
    description:
      'For each way of starting a new, independent instance with its data, on the same cluster and on another one: whether it works, whose limit it is when it does not, how it is done, what the source notices and what it needs. Reads the record of the application only; no database is contacted.',
  })
  @ApiResponse({ status: 200, type: DataCapabilitiesDto })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<DataCapabilitiesDto> {
    return this.capabilities.forApplication(id);
  }
}
