import { Controller, ForbiddenException, Get, Req } from '@nestjs/common';
import { Request } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { hasApplicationLimits } from '../../auth/utils/credential-ceiling.util';
import { DataDoor } from '../../iam/decorators/data-door.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import type { SealedStorageAccess } from '../utils/storage-access.util';
import { PlatformStorageAccessService } from '../services/platform-storage-access.service';

@ApiTags('Backups')
@ApiBearerAuth()
@DataDoor()
@Controller('backups/platform/storage-access')
@RequireSection('backup')
export class PlatformStorageAccessController {
  constructor(private readonly access: PlatformStorageAccessService) {}

  @Get()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'What opens the storage of the platform backup, sealed',
    description:
      'Where the platform backup is written and the keys of that storage, encrypted to the operator key registered on its policy. Flui cannot open it again. The CLI keeps it with the vault, so a rebuild finds the backup once this installation is gone.',
  })
  sealed(@Req() req: Request): Promise<SealedStorageAccess> {
    if (hasApplicationLimits(req.user as AuthenticatedUser)) {
      throw new ForbiddenException(
        'This key is limited to some projects or applications, and the platform backup holds the whole installation.',
      );
    }
    return this.access.sealed();
  }
}
