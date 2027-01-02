import { Controller, Delete, Get, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { ActionCycle } from '../action-cycle/action-cycle.decorator';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { SECTION } from '../iam/constants/iam-sections';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { RequireSection } from '../iam/decorators/require-section.decorator';
import { PlatformDatabasesView } from './platform-databases.core';
import { PlatformDatabasesService } from './platform-databases.service';

@ApiTags('Platform Updates')
@ApiBearerAuth()
@Controller('platform/databases')
@RequireSection(SECTION.INFRASTRUCTURE)
@RequirePermission(IAM_PERMISSION.PLATFORM_UPDATE)
export class PlatformDatabasesController {
  constructor(private readonly databases: PlatformDatabasesService) {}

  @Get()
  @ApiOperation({
    summary:
      "Where Flui's own databases are: the disk of its server or the shared volume",
  })
  view(): Promise<PlatformDatabasesView> {
    return this.databases.view();
  }

  @Post('move')
  @ActionCycle({
    action: 'POST /platform/databases/move',
    sentence: "move Flui's own databases to the disk of its server",
    consequence:
      'Flui is off for a minute or two, longer when its databases are large; applications keep running. The data is copied and compared first, and if anything goes wrong everything goes back by itself. The files on the shared volume stay until you remove them.',
    outcome: {
      read: () => ({
        state: 'uncertain',
        says: 'The move started, and Flui is off while it runs. How it went is where the databases are shown, as soon as Flui answers again.',
      }),
    },
  })
  @ApiOperation({
    summary: "Move Flui's own databases to the disk of its server",
    description:
      'Answers at once. Flui then stops answering while its databases move, and the view says how it went when it is back.',
  })
  move(@Req() req: Request): Promise<PlatformDatabasesView> {
    const user = req.user as AuthenticatedUser | undefined;
    return this.databases.move(user?.email ?? null);
  }

  @Delete('earlier-copies')
  @ActionCycle({
    action: 'DELETE /platform/databases/earlier-copies',
    sentence:
      "delete the files Flui's databases left on the shared volume when they moved",
    consequence:
      'They are as old as the move. Flui does not use them, and they cannot be brought back.',
    outcome: 'returned',
  })
  @ApiOperation({
    summary: 'Delete what the move left on the shared volume',
  })
  dropEarlierCopies(): Promise<PlatformDatabasesView> {
    return this.databases.dropEarlierCopies();
  }
}
