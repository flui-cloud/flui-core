import { Controller, Get } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { OwnServerGiveBackCommandDto } from './dto/own-server-give-back.dto';
import {
  ownServerGiveBackCommand,
  ownServerGiveBackScript,
} from './utils/own-server-give-back';

@ApiTags('Clusters')
@ApiBearerAuth()
@Controller('infrastructure/own-servers')
export class OwnServersController {
  @Get('uninstall-command')
  @RequireSection('clusters')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary: 'The command that gives one of your own servers back',
    description:
      'Deleting a cluster on your own servers gives each server back on its own. This is the same ' +
      'step by hand, for a server Flui could not reach: it removes the cluster software and its data, ' +
      'Flui’s services, network, firewall and logs, and Flui’s way in last. Your keys, users and ' +
      'packages stay, and so does the rule that keeps SSH to keys if you turned passwords off.',
  })
  @ApiOkResponse({ type: OwnServerGiveBackCommandDto })
  uninstallCommand(): OwnServerGiveBackCommandDto {
    return {
      command: ownServerGiveBackCommand(),
      rootCommand: ownServerGiveBackCommand('sh'),
      script: ownServerGiveBackScript(),
    };
  }
}
