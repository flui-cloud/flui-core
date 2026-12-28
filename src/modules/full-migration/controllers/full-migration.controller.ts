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
import { fullMigrationClause } from '../migration-clause';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { FullMigrationService } from '../services/full-migration.service';
import { FullMigrationViewService } from '../services/full-migration-view.service';
import {
  CreateFullMigrationDto,
  FullMigrationCutoverDto,
} from '../dto/create-full-migration.dto';
import { DestroySourceDto } from '../../app-migration/dto/destroy-source.dto';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { DataDoor } from '../../iam/decorators/data-door.decorator';
import {
  MigrationAccessLookups,
  assertMayDriveMigration,
  mayReadMigration,
  readableMigrations,
} from '../../app-migration/utils/migration-access.util';

/**
 * Full-app migration orchestrator (MVP-5c): move a live app + its managed
 * Postgres to another cluster and rewire the DB connection. Management-plane
 * gated like the rest of the lifecycle infra.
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
@ApiTags('Full Migration')
@ApiBearerAuth()
@Controller('full-migrations')
@RequireSection('backup')
export class FullMigrationController {
  constructor(
    private readonly service: FullMigrationService,
    private readonly views: FullMigrationViewService,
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
      throw new NotFoundException(`Full-migration ${id} not found`);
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
  // Every call asks. The migration does not exist until this call makes it, so
  // there is no id an "always" could be pinned to, and a standing yes would
  // cover every future move of any application.
  @ActionCycle({
    action: 'POST /full-migrations',
    sentence:
      'start moving a live application and its database to another cluster',
    clause: fullMigrationClause,
    consequence:
      'A second copy of both is built on the destination and kept in step with the live one, taking capacity there. Unless the request asked for a manual cutover, the migration then finishes by itself: application and database are served from the destination cluster and the source stops taking traffic, without asking again.',
    outcome: 'migration',
  })
  @ApiOperation({
    summary: 'Migrate a live app together with its managed Postgres',
  })
  async create(@Req() req: Request, @Body() dto: CreateFullMigrationDto) {
    for (const id of [dto.appId, dto.dbAppId]) {
      const source = await this.applications.findById(id);
      if (!source) continue;
      await this.access.assertCanMigrate(
        req.user as AuthenticatedUser,
        source,
        dto.targetClusterId,
      );
    }
    return this.service.create(this.userId(req), dto);
  }

  @Get()
  @RequirePermission(IAM_PERMISSION.APP_READ)
  async list(@Req() req: Request) {
    return readableMigrations(
      req.user as AuthenticatedUser,
      await this.views.listViews(this.userId(req)),
      this.lookups,
    );
  }

  @Get(':id')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  async get(@Req() req: Request, @Param('id') id: string) {
    await this.assertReadable(req, id);
    return this.views.getView(id);
  }

  @Post(':id/cutover')
  @OpenToLimitedKey()
  @DataDoor()
  @RequirePermission(IAM_PERMISSION.MIGRATION_EXECUTE)
  @ActionCycle({
    action: 'POST /full-migrations/:id/cutover',
    bind: ['id'],
    sentence:
      'cut migration {id} over to its destination, application and database together',
    consequence:
      'Both are served from the destination cluster from that moment, and the source keeps its data but stops taking traffic.',
    outcome: 'migration',
  })
  @ApiOperation({ summary: 'Fire the joint cutover of a READY full-migration' })
  async cutover(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: FullMigrationCutoverDto,
  ) {
    await this.assertDrivable(req, id);
    return this.service.cutover(id, dto ?? {});
  }

  @Post(':id/destroy-source')
  @OpenToLimitedKey()
  @DataDoor()
  @RequirePermission(IAM_PERMISSION.MIGRATION_EXECUTE)
  @ActionCycle({
    action: 'POST /full-migrations/:id/destroy-source',
    bind: ['id'],
    sentence:
      'destroy the source application and database that migration {id} ' +
      'moved away from — they do not come back',
    consequence:
      'An open bridge is closed first: clients still resolving the old cluster stop being forwarded. The source application workload and its routes are removed.',
    outcome: 'migration',
  })
  @ApiOperation({
    summary:
      'Close the bridge and destroy the source app workload after the cutover',
  })
  async destroySource(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: DestroySourceDto,
  ) {
    await this.assertDrivable(req, id);
    return this.service.destroySource(id, {
      closeBridge: dto?.closeBridge === true,
    });
  }

  @Delete(':id')
  @OpenToLimitedKey()
  @RequirePermission(IAM_PERMISSION.MIGRATION_EXECUTE)
  @ActionCycle({
    action: 'DELETE /full-migrations/:id',
    bind: ['id'],
    sentence:
      'abort migration {id}, and tear down the destination application ' +
      'and database it had already built',
    outcome: 'migration',
  })
  @ApiOperation({ summary: 'Abort a pre-cutover full-migration (both legs)' })
  async abort(@Req() req: Request, @Param('id') id: string) {
    await this.assertDrivable(req, id);
    return this.service.abort(id);
  }
}
