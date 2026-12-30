import {
  BadRequestException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  RequestMethod,
  ValidationPipe,
} from '@nestjs/common';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import {
  DiscoveryService,
  ExternalContextCreator,
  MetadataScanner,
  ModulesContainer,
} from '@nestjs/core';
import { RouteParamsFactory } from '@nestjs/core/router/route-params-factory';
import { STATIC_CONTEXT } from '@nestjs/core/injector/constants';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { DATA_DOOR_KEY } from '../../iam/decorators/data-door.decorator';
import { REQUIRED_PERMISSION_KEY } from '../../iam/decorators/require-permission.decorator';
import { ACTION_CYCLE_KEY, ActionCycleDecl } from '../action-cycle.decorator';
import { renderRoute, splitShape } from '../action-cycle.core';
import { CommandArguments } from './command.core';
import { DELEGATED_COMMAND, DelegatedCommand } from './delegated-command';

type Handler = (...args: unknown[]) => unknown;

/** One operation Flui can carry out for somebody who is no longer connected. */
export interface CatalogOperation {
  decl: ActionCycleDecl;
  instance: object;
  method: string;
  handler: Handler;
  /** Nest's own runner for it, resolving guards from the module that declares the route. */
  contexts: ExternalContextCreator;
  /** The class its body is checked against, when the route declares one. */
  bodyType?: new () => object;
}

/**
 * The closed list of what an approved command may be: the operations the API
 * itself puts behind a request, each with its own typed arguments. A command
 * names one of them; there is no way to store an address to call.
 */
@Injectable()
export class CommandCatalogService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CommandCatalogService.name);
  private readonly operations = new Map<string, CatalogOperation>();
  private readonly paramsFactory = new RouteParamsFactory();
  private readonly validation = new ValidationPipe({ transform: true });

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly contexts: ExternalContextCreator,
    private readonly modules: ModulesContainer,
  ) {}

  onApplicationBootstrap(): void {
    this.collect();
  }

  collect(): void {
    for (const wrapper of this.discovery.getControllers()) {
      const instance = wrapper.instance as object | undefined;
      if (!instance) continue;
      const prototype = Object.getPrototypeOf(instance) as object;
      for (const method of this.scanner.getAllMethodNames(prototype)) {
        const handler = (prototype as Record<string, unknown>)[method];
        if (typeof handler !== 'function') continue;
        const decl = Reflect.getMetadata(ACTION_CYCLE_KEY, handler) as
          | ActionCycleDecl
          | undefined;
        if (!decl?.action) continue;
        const moduleKey = this.moduleOf(instance);
        const missing = moduleKey
          ? this.guardsMissing(moduleKey, instance, handler)
          : ['its module'];
        if (missing.length) {
          this.logger.error(
            `${decl.action} cannot be carried out for an agent: ${missing.join(', ')} not found`,
          );
          continue;
        }
        this.operations.set(decl.action, {
          decl,
          instance,
          method,
          handler: handler as Handler,
          contexts: within(this.contexts, moduleKey as string),
          bodyType: bodyTypeOf(prototype, method),
        });
      }
    }
    this.logger.log(`${this.operations.size} operations can be carried out`);
  }

  private moduleOf(instance: object): string | undefined {
    for (const [key, module] of this.modules.entries()) {
      for (const wrapper of module.controllers.values()) {
        if (wrapper.instance === instance) return key;
      }
    }
    return undefined;
  }

  /** Nest skips a guard it cannot find without a word, which here would run the operation unchecked. */
  private guardsMissing(
    moduleKey: string,
    instance: object,
    handler: object,
  ): string[] {
    const injectables = this.modules.get(moduleKey)?.injectables;
    return [instance.constructor, handler]
      .flatMap(
        (target) =>
          (Reflect.getMetadata(GUARDS_METADATA, target) ?? []) as unknown[],
      )
      .filter(
        (guard) =>
          typeof guard === 'function' && !injectables?.get(guard)?.instance,
      )
      .map((guard) => (guard as { name: string }).name);
  }

  get(action: string): CatalogOperation | undefined {
    return this.operations.get(action);
  }

  /** What the audit of an operation says of it: what it takes, and whether it reads people's data. */
  auditOf(action: string): { permission?: string; dataAccess: boolean } {
    const handler = this.operations.get(action)?.handler;
    if (!handler) return { dataAccess: false };
    const permission = Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler) as
      | string
      | undefined;
    return {
      permission,
      dataAccess:
        !!Reflect.getMetadata(DATA_DOOR_KEY, handler) ||
        permission === IAM_PERMISSION.DATA_COPY ||
        permission === IAM_PERMISSION.DATA_ACCESS,
    };
  }

  /** What always waits for a person. A route that waits only for some bodies reads no operation key for the others. */
  actionsThatAlwaysWait(): string[] {
    return [...this.operations]
      .filter(([, { decl }]) => !decl.everyTime?.only)
      .map(([action]) => action);
  }

  /**
   * Refuses arguments the route would refuse, before anybody is asked: a yes
   * to something that cannot run is a yes to nothing.
   */
  async check(action: string, body: unknown): Promise<void> {
    const type = this.operations.get(action)?.bodyType;
    if (!type) return;
    await this.validation.transform(body ?? {}, {
      type: 'body',
      metatype: type,
    });
  }

  /**
   * Runs the operation with every guard of its route asked again, for the
   * person and the credential as they are now.
   */
  async run(
    action: string,
    args: CommandArguments,
    command: DelegatedCommand,
  ): Promise<unknown> {
    const operation = this.operations.get(action);
    if (!operation) {
      throw new BadRequestException(`${action} is not something Flui can run`);
    }
    const target = operation.contexts.create(
      operation.instance as never,
      operation.handler as never,
      operation.method,
      ROUTE_ARGS_METADATA,
      {
        exchangeKeyForValue: (
          type: number,
          data: unknown,
          [req, res]: unknown[],
        ) =>
          this.paramsFactory.exchangeKeyForValue(
            type as RouteParamtypes,
            data as string,
            { req, res, next: undefined } as never,
          ),
      } as never,
      STATIC_CONTEXT,
      undefined,
      { guards: true, interceptors: true, filters: false },
      'http',
    );
    return (target as Handler)(requestFor(operation, args, command), {
      setHeader: () => undefined,
      status: () => undefined,
    });
  }
}

/** The runner looks for its host among providers, where a controller is never found. */
function within(
  contexts: ExternalContextCreator,
  moduleKey: string,
): ExternalContextCreator {
  return Object.assign(Object.create(contexts), {
    getContextModuleKey: () => moduleKey,
    getHostModuleKey: () => moduleKey,
  }) as ExternalContextCreator;
}

function requestFor(
  operation: CatalogOperation,
  args: CommandArguments,
  command: DelegatedCommand,
): object {
  const { verb, pattern } = splitShape(operation.decl.action);
  const declared = Reflect.getMetadata(METHOD_METADATA, operation.handler) as
    | RequestMethod
    | undefined;
  return {
    method: declared === undefined ? verb : RequestMethod[declared],
    path: `/api/v1${renderRoute(pattern, args.params) ?? pattern}`,
    route: { path: `/api/v1${pattern}` },
    params: { ...args.params },
    query: { ...args.query },
    body: args.body ?? {},
    headers: {},
    user: command.user,
    [DELEGATED_COMMAND]: command,
  };
}

function bodyTypeOf(
  prototype: object,
  method: string,
): (new () => object) | undefined {
  const args = Reflect.getMetadata(
    ROUTE_ARGS_METADATA,
    prototype.constructor,
    method,
  ) as Record<string, { index: number; data?: unknown }> | undefined;
  const types = Reflect.getMetadata('design:paramtypes', prototype, method) as
    | unknown[]
    | undefined;
  for (const [key, { index, data }] of Object.entries(args ?? {})) {
    if (Number(key.split(':')[0]) !== RouteParamtypes.BODY || data) continue;
    const type = types?.[index];
    if (typeof type === 'function' && type !== Object) {
      return type as new () => object;
    }
  }
  return undefined;
}
