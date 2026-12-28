import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { RequireSection } from '../iam/decorators/require-section.decorator';
import { ActionCycle } from '../action-cycle/action-cycle.decorator';
import { sshKeyAdded, passwordLoginSet } from './ssh-access.outcome';
import { SshAccessService } from './ssh-access.service';
import {
  AddSshKeyDto,
  SshAccessChangeDto,
  SshAccessViewDto,
  SshPasswordLoginDto,
} from './ssh-access.dto';

@ApiTags('Clusters')
@ApiBearerAuth()
@Controller('infrastructure/clusters/:clusterId/ssh-access')
export class SshAccessController {
  constructor(private readonly access: SshAccessService) {}

  @Get()
  @RequireSection('clusters')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary:
      'Per server: whether SSH accepts a password, how root may log in, the personal keys it accepts and whether Flui’s rule is there',
  })
  @ApiOkResponse({ type: SshAccessViewDto })
  view(
    @Param('clusterId', ParseUUIDPipe) clusterId: string,
  ): Promise<SshAccessViewDto> {
    return this.access.view(clusterId);
  }

  @Post('keys')
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ActionCycle({
    action: 'POST /infrastructure/clusters/:clusterId/ssh-access/keys',
    bind: ['clusterId'],
    sentence:
      'add an SSH key that logs in to every server of cluster {clusterId}',
    consequence:
      'Whoever holds the matching private key can log in to these servers whenever their SSH is open to them.',
    outcome: { read: sshKeyAdded },
  })
  @ApiOperation({
    summary: 'Add a personal public key to every server of the cluster',
  })
  @ApiOkResponse({ type: SshAccessChangeDto })
  addKey(
    @Param('clusterId', ParseUUIDPipe) clusterId: string,
    @Body() body: AddSshKeyDto,
  ): Promise<SshAccessChangeDto> {
    return this.access.addKey(clusterId, body.publicKey);
  }

  @Put('password-login')
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ActionCycle({
    action: 'PUT /infrastructure/clusters/:clusterId/ssh-access/password-login',
    bind: ['clusterId'],
    sentence:
      'turn SSH password login on or off on the servers of cluster {clusterId}',
    consequence:
      'Off leaves keys and Flui’s certificates as the only way in over SSH; the provider console still takes the root password. On puts back each server’s own setting.',
    outcome: { read: passwordLoginSet },
  })
  @ApiOperation({
    summary:
      'Turn SSH password login off on every server, or give each server its own setting back',
    description:
      'Off writes a rule read before the server’s own files, checks it with `sshd -t`, reloads SSH, then logs in again: a server Flui cannot get back into puts its previous setting back on its own within three minutes. Refused while a server accepts no personal key, unless `withoutPersonalKey` confirms the provider console is enough, and while no personal key has logged in to a server whose SSH answers everyone, unless `withoutTriedKey` confirms turning passwords off untried.',
  })
  @ApiOkResponse({ type: SshAccessChangeDto })
  setPasswordLogin(
    @Param('clusterId', ParseUUIDPipe) clusterId: string,
    @Body() body: SshPasswordLoginDto,
  ): Promise<SshAccessChangeDto> {
    return this.access.setPasswordLogin(clusterId, body.allowed, {
      withoutPersonalKey: body.withoutPersonalKey ?? false,
      withoutTriedKey: body.withoutTriedKey ?? false,
    });
  }
}
