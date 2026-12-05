import { Body, Controller, Post, Req } from '@nestjs/common';
import { Request } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { SECTION } from '../../iam/constants/iam-sections';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { InstallValuesService } from '../services/install-values.service';
import {
  InstallValuesPlan,
  InstallValuesResult,
} from '../interfaces/install-values.interface';
import {
  ApplyInstallValuesDto,
  ConfirmInstallValuesDto,
  PlanInstallValuesDto,
} from '../dto/install-values.dto';
import {
  ConfirmValuesResult,
  ConfirmedValuesService,
} from '../services/confirmed-values.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { actorFromRequest } from '../../auth/utils/actor.util';

@ApiTags('Platform Updates')
@ApiBearerAuth()
@Controller('platform/updates/manifests/values')
@RequireSection(SECTION.INFRASTRUCTURE)
export class InstallValuesController {
  constructor(
    private readonly installValues: InstallValuesService,
    private readonly confirmedValues: ConfirmedValuesService,
  ) {}

  @Post('plan')
  @RequirePermission(IAM_PERMISSION.PLATFORM_UPDATE)
  @ApiOperation({
    summary:
      'Which values a cluster master was built with, proven file by file',
    description:
      'For an installation that predates the record the installer now keeps. Without a clusterId, the control cluster. Gathers candidate values from Flui and the running platform, and keeps one only when rendering a file with it reproduces the copy on the master exactly. Reads only digests from the master, never supplies a secret, and writes nothing. The plan id it returns is what the apply call must be given.',
  })
  plan(@Body() body: PlanInstallValuesDto): Promise<InstallValuesPlan> {
    return this.installValues.plan(body?.clusterId);
  }

  @Post('apply')
  @RequirePermission(IAM_PERMISSION.PLATFORM_UPDATE)
  @ApiOperation({
    summary: 'Record the proven values of a reconstruction that was previewed',
    description:
      'Recomputes the reconstruction and refuses if it differs from the plan. Writes only proven values, and never over a record the installer or an earlier reconstruction already wrote.',
  })
  apply(@Body() body: ApplyInstallValuesDto): Promise<InstallValuesResult> {
    return this.installValues.apply(body.planId, body.clusterId);
  }

  @Post('confirm')
  @RequirePermission(IAM_PERMISSION.PLATFORM_UPDATE)
  @ApiOperation({
    summary: 'Record values a person vouches for that no file proves',
    description:
      'For a value every manifest naming it was changed away from, such as the domain an installation was created with. Only a variable this release uses, never a secret, never over a value the installer or a proof recorded. Without `apply`, writes nothing and shows what Flui sees on the cluster for each name. Recorded apart from proven values, and in the audit log.',
  })
  confirm(
    @Req() req: Request,
    @Body() body: ConfirmInstallValuesDto,
  ): Promise<ConfirmValuesResult> {
    const user = req.user as AuthenticatedUser | undefined;
    const actor = actorFromRequest(req as never);
    return this.confirmedValues.confirm(
      body.values,
      { clusterId: body.clusterId, apply: body.apply === true },
      {
        userId: user?.userId,
        email: user?.email,
        actorKind: actor.kind,
        actorKeyId: actor.keyId ?? null,
      },
    );
  }
}
