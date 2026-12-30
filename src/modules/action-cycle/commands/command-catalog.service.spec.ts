import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  ForbiddenException,
  INestApplication,
  Injectable,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import {
  APP_GUARD,
  APP_INTERCEPTOR,
  DiscoveryModule,
  DiscoveryService,
  ExternalContextCreator,
  MetadataScanner,
  ModulesContainer,
} from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { ActionCycle } from '../action-cycle.decorator';
import { CommandCatalogService } from './command-catalog.service';
import { CommandReplayInterceptor } from './command-replay.interceptor';
import { DELEGATED_COMMAND, DelegatedCommand } from './delegated-command';

class CopiesDto {
  @IsInt()
  @Min(0)
  @Max(5)
  replicas: number;

  @IsOptional()
  @IsInt()
  wait?: number;
}

const seen: string[] = [];
const allowed = { global: true, route: true };

@Injectable()
class GlobalGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    seen.push(`global ${req.method} ${req.path} ${req.user?.userId}`);
    return allowed.global;
  }
}

@Injectable()
class RouteGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    seen.push(`route ${context.switchToHttp().getRequest().params.id}`);
    return allowed.route;
  }
}

@Controller('things')
class ThingsController {
  @Patch(':id/copies')
  @UseGuards(RouteGuard)
  @ActionCycle({
    action: 'PATCH /things/:id/copies',
    bind: ['id'],
    sentence: 'change the copies of {id}',
    outcome: 'replicas',
  })
  copies(
    @Param('id') id: string,
    @Body() dto: CopiesDto,
    @Query('soft') soft: string,
    @Req() req: { user: { userId: string } },
  ) {
    seen.push('effect');
    return {
      id,
      dto: dto instanceof CopiesDto,
      n: dto.replicas,
      soft,
      by: req.user.userId,
    };
  }

  @Post(':id/plain')
  plain() {
    return 'not in the catalogue';
  }
}

const command = (over: Partial<DelegatedCommand> = {}): DelegatedCommand => ({
  commandId: 'c1',
  grantId: 'g1',
  user: { userId: 'owner' } as never,
  actor: { kind: 'agent' },
  onDispatch: () => {
    seen.push('dispatched');
    return Promise.resolve();
  },
  ...over,
});
const args = (body: unknown) => ({
  params: { id: 't1' },
  query: { soft: 'yes' },
  body,
});
const COPIES = 'PATCH /things/:id/copies';

describe('what an approved command may run', () => {
  let app: INestApplication;
  let built: TestingModule;
  let catalog: CommandCatalogService;

  beforeAll(async () => {
    built = await Test.createTestingModule({
      imports: [DiscoveryModule],
      controllers: [ThingsController],
      providers: [
        CommandCatalogService,
        RouteGuard,
        { provide: APP_GUARD, useClass: GlobalGuard },
        { provide: APP_INTERCEPTOR, useClass: CommandReplayInterceptor },
      ],
    }).compile();
    app = built.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true }));
    await app.init();
    catalog = built.get(CommandCatalogService);
  });
  afterAll(() => app.close());
  beforeEach(() => {
    seen.length = 0;
    Object.assign(allowed, { global: true, route: true });
  });

  it('is the closed list of operations the API declares', () => {
    expect(catalog.actionsThatAlwaysWait()).toEqual([COPIES]);
  });

  it('passes every guard, records the departure, then reaches the operation', async () => {
    await expect(
      catalog.run(COPIES, args({ replicas: 2 }), command()),
    ).resolves.toEqual({ id: 't1', dto: true, n: 2, soft: 'yes', by: 'owner' });
    expect(seen).toEqual([
      'global PATCH /api/v1/things/t1/copies owner',
      'route t1',
      'dispatched',
      'effect',
    ]);
  });

  it.each(['global', 'route'] as const)(
    'stops at the %s guard with nothing sent',
    async (which) => {
      allowed[which] = false;
      await expect(
        catalog.run(COPIES, args({ replicas: 2 }), command()),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(seen).not.toContain('dispatched');
      expect(seen).not.toContain('effect');
    },
  );

  it('does not reach the operation when the departure cannot be recorded', async () => {
    const lost = command({ onDispatch: () => Promise.reject(new Error('x')) });
    await expect(
      catalog.run(COPIES, args({ replicas: 2 }), lost),
    ).rejects.toThrow('x');
    expect(seen).not.toContain('effect');
  });

  it('checks the arguments before anybody is asked, and again when it runs', async () => {
    await expect(catalog.check(COPIES, { replicas: 9 })).rejects.toMatchObject({
      status: 400,
    });
    await expect(catalog.check(COPIES, { replicas: 5 })).resolves.toBe(
      undefined,
    );
    await expect(
      catalog.run(COPIES, args({ replicas: 9 }), command()),
    ).rejects.toMatchObject({ status: 400 });
    expect(seen).not.toContain('effect');
  });

  it('runs nothing that is not on the list', async () => {
    await expect(
      catalog.run('POST /things/:id/plain', args({}), command()),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('refuses to run an operation whose guard it cannot ask', () => {
    const modules = built.get(ModulesContainer);
    const host = [...modules.values()].find((m) =>
      m.controllers.has(ThingsController),
    )!;
    const guard = host.injectables.get(RouteGuard)!;
    host.injectables.delete(RouteGuard);
    const blind = new CommandCatalogService(
      built.get(DiscoveryService),
      built.get(MetadataScanner),
      built.get(ExternalContextCreator),
      modules,
    );
    blind.collect();
    host.injectables.set(RouteGuard, guard);
    expect(blind.actionsThatAlwaysWait()).toEqual([]);
  });

  it('marks its request with something no client can send', () => {
    expect(typeof DELEGATED_COMMAND).toBe('symbol');
    expect(JSON.parse('{"delegatedCommand":true}')[DELEGATED_COMMAND]).toBe(
      undefined,
    );
  });
});
