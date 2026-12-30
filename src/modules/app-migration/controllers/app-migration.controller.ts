import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { OpenToLimitedKey } from '../../iam/decorators/open-to-limited-key.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { ActionCycle } from '../../action-cycle/action-cycle.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { AppMigrationService } from '../services/app-migration.service';
import { CreateAppMigrationDto } from '../dto/create-app-migration.dto';
import { DestroySourceDto } from '../dto/destroy-source.dto';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { DataDoor } from '../../iam/decorators/data-door.decorator';
import {
  MigrationAccessLookups,
  assertMayDriveMigration,
  mayReadMigration,
  readableMigrations,
} from '../utils/migration-access.util';

/**
 * Application migration machine (plan §6 step 2): move a live app's workload to
 * another cluster. Management-plane / admin gated like the rest of the
 * lifecycle infra.
 *
 * The permissions on the routes below take nothing from anybody: the `backup`
 * section already admits only `full`, which is `cluster:manage` at global
 * scope, and both roles that hold it (`maintainer`, `owner`) hold
 * `migration:execute` too. They are here for the credential ceiling, which
 * reads `@RequirePermission` and `@AppAction` and nothing else —
 * without them a key scoped to "look at migrations" starts and aborts them
 * over plain HTTP. `app:read` on the reads and deliberately not `cluster:read`:
 * the lists answer with the caller's own migrations and a sandbox guest is
 * shown them for real, holding `app:read` and no cluster permission at all.
 */
@ApiTags('App Migration')
@ApiBearerAuth()
@Controller('app-migrations')
@RequireSection('backup')
export class AppMigrationController {
  constructor(
    private readonly service: AppMigrationService,
    private readonly access: ApplicationAccessService,
    private readonly applications: ApplicationsRepository,
  ) {}

  private get lookups(): MigrationAccessLookups {
    return { access: this.access, applications: this.applications };
  }

  private userId(req: Request): string {
    const u = req.user as { userId?: string; id?: string } | undefined;
    return u?.id ?? u?.userId ?? '00000000-0000-0000-0000-000000000000';
  }

  private async assertReadable(req: Request, id: string) {
    const migration = await this.service.findById(id);
    const user = req.user as AuthenticatedUser;
    if (!(await mayReadMigration(user, migration, this.lookups))) {
      throw new NotFoundException(`Migration ${id} not found`);
    }
    return migration;
  }

  private async assertDrivable(req: Request, id: string): Promise<void> {
    const migration = await this.assertReadable(req, id);
    await assertMayDriveMigration(
      req.user as AuthenticatedUser,
      migration,
      this.lookups,
    );
  }

  @Post()
  @OpenToLimitedKey()
  @DataDoor()
  @RequirePermission(IAM_PERMISSION.MIGRATION_EXECUTE)
  @ApiOperation({
    summary: "Migrate an application's workload to another cluster",
  })
  async create(@Req() req: Request, @Body() dto: CreateAppMigrationDto) {
    const source = await this.applications.findById(dto.srcAppId);
    if (source) {
      await this.access.assertCanMigrate(
        req.user as AuthenticatedUser,
        source,
        dto.targetClusterId,
      );
    }
    return this.service.view(await this.service.create(this.userId(req), dto));
  }

  @Get()
  @RequirePermission(IAM_PERMISSION.APP_READ)
  async list(@Req() req: Request) {
    return readableMigrations(
      req.user as AuthenticatedUser,
      await this.service.listViews(this.userId(req)),
      this.lookups,
    );
  }

  @Get(':id')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  async get(@Req() req: Request, @Param('id') id: string) {
    await this.assertReadable(req, id);
    return this.service.getView(id);
  }

  @Post(':id/cutover')
  @OpenToLimitedKey()
  @DataDoor()
  @RequirePermission(IAM_PERMISSION.MIGRATION_EXECUTE)
  @ActionCycle({
    action: 'POST /app-migrations/:id/cutover',
    bind: ['id'],
    sentence: 'cut application migration {id} over to the destination cluster',
    consequence:
      'The application is served from the destination cluster and its name is repointed there. With the bridge, the source cluster forwards the clients that still resolve it and its workload stops; without it, the source workload stops taking traffic as DNS caches expire.',
    outcome: 'migration',
  })
  @ApiOperation({
    summary: 'Fire the cutover of a READY manual migration (rebind + DNS flip)',
  })
  async cutover(@Req() req: Request, @Param('id') id: string) {
    await this.assertDrivable(req, id);
    return this.service.cutover(id);
  }

  @Post(':id/destroy-source')
  @OpenToLimitedKey()
  @DataDoor()
  @RequirePermission(IAM_PERMISSION.MIGRATION_EXECUTE)
  @ActionCycle({
    action: 'POST /app-migrations/:id/destroy-source',
    bind: ['id'],
    sentence:
      'destroy the source workload that application migration {id} moved ' +
      'away from — it does not come back',
    consequence:
      'An open bridge is closed first: clients still resolving the old cluster stop being forwarded. The source workload and its routes are removed.',
    outcome: 'migration',
  })
  @ApiOperation({
    summary:
      'Close the bridge and destroy the source workload after the cutover (plan §6 DESTROY)',
  })
  async destroySource(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: DestroySourceDto,
  ) {
    await this.assertDrivable(req, id);
    return this.service.view(
      await this.service.destroySource(id, {
        closeBridge: dto?.closeBridge === true,
      }),
    );
  }

  @Delete(':id')
  @OpenToLimitedKey()
  @RequirePermission(IAM_PERMISSION.MIGRATION_EXECUTE)
  @ActionCycle({
    action: 'DELETE /app-migrations/:id',
    bind: ['id'],
    sentence:
      'abort application migration {id}, and tear down the destination ' +
      'workload it had already built',
    outcome: 'migration',
  })
  @ApiOperation({
    summary:
      'Abort a pre-cutover migration (tears the destination workload down)',
  })
  async abort(@Req() req: Request, @Param('id') id: string) {
    await this.assertDrivable(req, id);
    return this.service.abort(id);
  }
}
