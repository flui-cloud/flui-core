import {
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { agentSurfaceOf } from '../../auth/utils/actor-surface';
import { actorFromRequest, keyIdOf } from '../../auth/utils/actor.util';
import { mcpScopesOf } from '../../auth/utils/credential-ceiling.util';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { AddressKeysDto } from '../dto/address-keys.dto';
import { AddressKeysService } from '../services/address-keys.service';

@ApiTags('Stacks')
@ApiBearerAuth()
@ApiParam({ name: 'projectId', format: 'uuid' })
@ApiParam({ name: 'instanceId', format: 'uuid' })
@Controller('projects/:projectId/stack-instances/:instanceId/address-keys')
export class AddressKeysController {
  constructor(private readonly addressKeys: AddressKeysService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'What opens the addresses of a temporary instance to a script',
    description:
      'Every address of a temporary instance asks who is coming, unless the instance was made open to anybody: then no cookie is needed, and `reason` says so. This gives, for each one the caller may open, a cookie that opens it to a test or a script without giving it a Flui API key. Each opens one address and nothing else. On an instance that sleeps only a page asked for as a browser does wakes it.',
  })
  @ApiResponse({ status: 200, type: AddressKeysDto })
  @ApiResponse({
    status: 403,
    description:
      'The assistant asked, or an agent for an instance with data of the original nobody made anonymous, or a session limited by its identity provider',
  })
  @ApiResponse({ status: 409, description: 'The instance is past its end' })
  @ApiResponse({ status: 404, description: 'No such instance in this project' })
  of(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Req() req: Request,
  ): Promise<AddressKeysDto> {
    const user = req.user as AuthenticatedUser;
    const keyId = keyIdOf(req);
    if (agentSurfaceOf(req.headers) === 'assistant') {
      throw new ForbiddenException(
        'What opens an address is not given in a conversation. Run `flui stack instance access` for it.',
      );
    }
    // Its limits are in the session alone, and what is given here would forget them.
    if (!keyId && mcpScopesOf(user).length) {
      throw new ForbiddenException(
        'This session is limited by its identity provider. Ask with an API key instead.',
      );
    }
    return this.addressKeys.of(user, projectId, instanceId, {
      keyId,
      agent: actorFromRequest(req).kind === 'agent',
    });
  }
}
