import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApplicationEnvVar } from '../applications/interfaces/source-config.interface';
import { ApplicationsRepository } from '../applications/repositories/applications.repository';
import { AppConfigService } from '../applications/services/app-config.service';
import {
  withAdvisoryLock,
  withAdvisoryLockWaiting,
} from '../common/leadership/advisory-lock';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import { variablesOf } from './application-variables';
import { ModelMonth, ModelUse } from './gateway-client';
import {
  AccessVariables,
  gatewaySetup,
  modelsLost,
  namesOf,
  ownerOf,
  plainNamesOf,
  plainValuesOf,
  reachWith,
} from './model-access.core';
import { ModelAccessEntity } from './model-access.entity';
import { GatewayState, ModelGatewayService } from './model-gateway.service';
import { ModelSourcesService } from './model-sources.service';

export interface AccessAsked {
  models: string[];
  tokensPerMonth?: number | null;
  requestsPerMinute?: number | null;
  variables?: Partial<AccessVariables>;
  allowOnControlServer?: boolean;
}

export interface Asker {
  userId?: string;
  userEmail?: string;
}

const DAY_MS = 86_400_000;

/** Left out, a limit stays as it was; null takes it away. */
const kept = (
  asked: number | null | undefined,
  before: number | null | undefined,
): number | null => (asked === undefined ? (before ?? null) : asked);

const NOT_YET =
  'The model gateway did not take the change yet. Flui tries again every minute.';

const NOT_WRITTEN =
  'The cluster did not take the variables of the application yet. Flui tries again every minute.';

const KEY_LOST = 'The key of this application can no longer be read. Renew it.';

const isStillThere = ({ application }: ModelAccessEntity): boolean =>
  !!application && !application.deletedAt;

const lockOf = (clusterId: string): string => `model-gateway:${clusterId}`;

@Injectable()
export class ModelAccessService {
  private readonly logger = new Logger(ModelAccessService.name);
  /** One change at a time on a cluster, and one connection of the database waiting for it. */
  private readonly lines = new Map<string, Promise<unknown>>();

  constructor(
    @InjectRepository(ModelAccessEntity)
    private readonly accesses: Repository<ModelAccessEntity>,
    private readonly applications: ApplicationsRepository,
    private readonly variables: AppConfigService,
    private readonly encryption: EncryptionService,
    private readonly sources: ModelSourcesService,
    private readonly gateways: ModelGatewayService,
    private readonly dataSource: DataSource,
  ) {}

  async onCluster(clusterId: string): Promise<ModelAccessEntity[]> {
    return (await this.everyOn(clusterId)).filter(isStillThere);
  }

  private everyOn(clusterId: string): Promise<ModelAccessEntity[]> {
    return this.accesses.find({
      where: { clusterId },
      relations: { application: true },
      order: { createdAt: 'ASC' },
    });
  }

  of(applicationId: string): Promise<ModelAccessEntity | null> {
    return this.accesses.findOne({ where: { applicationId } });
  }

  async give(
    applicationId: string,
    asked: AccessAsked,
    by: Asker,
  ): Promise<ModelAccessEntity> {
    const { clusterId } = await this.applicationOf(applicationId);
    const models = [...new Set(asked.models)];
    await this.assertOffered(clusterId, models);
    return this.alone(clusterId, async () => {
      const app = await this.applicationOf(applicationId);
      await this.assertNotTheGateway(app);
      const before = await this.of(applicationId);
      const variables = this.variablesAsked(app, asked, before);
      await this.gateways.ensure(clusterId, {
        ...by,
        allowOnControlServer: asked.allowOnControlServer,
      });
      if (before) await this.clear(app, before, variables);
      const row = {
        applicationId,
        clusterId,
        models,
        tokensPerMonth: kept(asked.tokensPerMonth, before?.tokensPerMonth),
        requestsPerMinute: kept(
          asked.requestsPerMinute,
          before?.requestsPerMinute,
        ),
        variables,
        encryptedKey: before?.encryptedKey ?? this.newKey(),
        state: 'waiting' as const,
        reason: null,
      };
      await this.accesses.upsert(row, ['applicationId']);
      await this.bringUpOrWait(clusterId);
      return this.of(applicationId);
    });
  }

  /** Another key for the same models. The one before stops working as soon as this one works. */
  async renewKey(applicationId: string): Promise<ModelAccessEntity> {
    const { clusterId } = await this.mustHave(applicationId);
    return this.alone(clusterId, async () => {
      const access = await this.mustHave(applicationId);
      await this.accesses.update(
        { id: access.id },
        { encryptedKey: this.newKey(), state: 'waiting', reason: null },
      );
      await this.bringUpOrWait(clusterId);
      return this.of(applicationId);
    });
  }

  /** What to write by hand where an application does not read its variables. */
  async shown(
    access: ModelAccessEntity,
  ): Promise<{ key: string; address?: string }> {
    const gateway = await this.gateways.of(access.clusterId);
    const seen = gateway && (await this.gateways.look(gateway));
    return {
      key: (access.variables.pasteAs ?? '{key}').replace('{key}', () =>
        this.encryption.decrypt(access.encryptedKey),
      ),
      ...(seen?.state === 'running' && {
        address: this.gateways.addressOf(seen.server),
      }),
    };
  }

  /** The variables go first: if the cluster does not answer, the access is still there to be taken away again. */
  async take(applicationId: string): Promise<void> {
    const { clusterId } = await this.mustHave(applicationId);
    await this.alone(clusterId, async () => {
      const access = await this.mustHave(applicationId);
      await this.clear(await this.applicationOf(applicationId), access);
      await this.accesses.delete({ id: access.id });
      await this.bringUpOrWait(clusterId);
    });
  }

  async usage(applicationId: string, days: number): Promise<ModelUse[]> {
    const access = await this.mustHave(applicationId);
    const gateway = await this.gateways.of(access.clusterId);
    const seen = gateway && (await this.gateways.look(gateway));
    if (seen?.state !== 'running') return [];
    const today = Date.now();
    const day = (at: number) => new Date(at).toISOString().slice(0, 10);
    return this.gateways.ask(seen.server, (client) =>
      client.usedBy(
        ownerOf(access.id),
        day(today - (days - 1) * DAY_MS),
        day(today),
      ),
    );
  }

  /** What each application used this month, by its id. Empty when the gateway does not say. */
  async months(
    accesses: ModelAccessEntity[],
    seen: GatewayState | null,
  ): Promise<Map<string, ModelMonth>> {
    if (seen?.state !== 'running' || !accesses.length) return new Map();
    try {
      const byOwner = await this.gateways.ask(seen.server, (client) =>
        client.months(),
      );
      return new Map(
        accesses.flatMap((access) => {
          const month = byOwner.get(ownerOf(access.id));
          return month ? [[access.applicationId, month] as const] : [];
        }),
      );
    } catch (error) {
      this.logger.warn(
        `What was used this month could not be read: ${(error as Error).message}`,
      );
      return new Map();
    }
  }

  async withMonth(
    applicationId: string,
  ): Promise<{ access: ModelAccessEntity; month?: ModelMonth } | null> {
    const access = await this.of(applicationId);
    if (!access) return null;
    const gateway = await this.gateways.of(access.clusterId);
    const seen = gateway && (await this.gateways.look(gateway));
    const month = (await this.months([access], seen)).get(applicationId);
    return { access, month };
  }

  async removeGateway(clusterId: string, by: Asker): Promise<void> {
    await this.alone(clusterId, async () => {
      const gateway = await this.gateways.of(clusterId);
      if (!gateway) {
        throw new NotFoundException('This cluster has no model gateway.');
      }
      const using = await this.onCluster(clusterId);
      if (using.length) {
        throw new ConflictException(
          `Applications still use it: ${using.map((a) => a.application?.name ?? a.applicationId).join(', ')}. Take their models away first.`,
        );
      }
      await this.gateways.remove(gateway, by.userId);
    });
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async round(): Promise<void> {
    for (const { clusterId } of await this.gateways.all()) {
      await this.settle(clusterId);
    }
  }

  /**
   * Brings a gateway to what the applications of its cluster were given. Asked
   * once a minute, which is what finds an application that was deleted, a key
   * of a provider that was replaced, and a gateway that has just started. A
   * change under way does the same at its end, so this leaves it alone.
   */
  async settle(clusterId: string): Promise<void> {
    await withAdvisoryLock(this.dataSource, lockOf(clusterId), () =>
      this.bringUpOrWait(clusterId),
    );
  }

  private alone<T>(clusterId: string, work: () => Promise<T>): Promise<T> {
    const turn = () =>
      withAdvisoryLockWaiting(this.dataSource, lockOf(clusterId), work);
    const mine = (this.lines.get(clusterId) ?? Promise.resolve()).then(
      turn,
      turn,
    );
    this.lines.set(clusterId, mine);
    const leave = () => {
      if (this.lines.get(clusterId) === mine) this.lines.delete(clusterId);
    };
    mine.then(leave, leave);
    return mine;
  }

  private async bringUpOrWait(clusterId: string): Promise<void> {
    try {
      await this.bringUp(clusterId);
    } catch (error) {
      // Never the error itself: it carries the request, and so the keys.
      this.logger.warn(
        `The model gateway of cluster ${clusterId} could not be set up: ${(error as Error).message}`,
      );
      await this.accesses.update(
        { clusterId, state: 'waiting' },
        { reason: NOT_YET },
      );
    }
  }

  private async bringUp(clusterId: string): Promise<void> {
    const gateway = await this.gateways.of(clusterId);
    if (!gateway) return;
    const seen = await this.gateways.look(gateway);
    if (seen.state === 'starting') return;
    const every = await this.everyOn(clusterId);
    const accesses = every.filter(isStillThere);
    if (seen.state === 'failed') {
      for (const access of accesses) {
        await this.say(access, 'failed', seen.reason);
      }
      return;
    }

    const keys = new Map<string, string>();
    for (const access of accesses) {
      try {
        keys.set(access.id, this.encryption.decrypt(access.encryptedKey));
      } catch {
        await this.say(access, 'failed', KEY_LOST);
      }
    }
    const open = accesses.filter((access) => keys.has(access.id));
    const origins = await this.sources.of(clusterId);
    await this.gateways.apply(
      gateway,
      seen.server,
      gatewaySetup(
        open.map((access) => ({
          id: access.id,
          models: access.models,
          tokensPerMonth: access.tokensPerMonth,
          requestsPerMinute: access.requestsPerMinute,
          secret: keys.get(access.id),
        })),
        origins,
      ),
    );
    for (const access of every) {
      if (!isStillThere(access)) await this.accesses.delete({ id: access.id });
    }
    const address = this.gateways.addressOf(seen.server);
    for (const access of open) {
      try {
        await this.openWay(access, seen.server);
        await this.hand(access, address, keys.get(access.id));
      } catch (error) {
        this.logger.warn(
          `The variables of application ${access.applicationId} could not be written: ${(error as Error).message}`,
        );
        await this.say(access, 'waiting', NOT_WRITTEN);
        continue;
      }
      const lost = modelsLost(access, origins);
      await this.say(
        access,
        lost.length === access.models.length ? 'failed' : 'ready',
        lost.length ? `Nothing answers for ${lost.join(', ')} any more.` : null,
      );
    }
  }

  private async say(
    access: ModelAccessEntity,
    state: ModelAccessEntity['state'],
    reason: string | null,
  ): Promise<void> {
    if (access.state === state && access.reason === reason) return;
    await this.accesses.update({ id: access.id }, { state, reason });
  }

  /** Lets an application that refuses private addresses call the one of the gateway. */
  private async openWay(
    access: ModelAccessEntity,
    server: ApplicationEntity,
  ): Promise<void> {
    const { application: app, variables, state } = access;
    if (!variables.reach) return;
    const before = variables.reached ?? [];
    const reached = await this.gateways.privateAddressesOf(server);
    const saved = this.savedValue(app, variables.reach);
    const wanted = reachWith(saved, before, reached);
    if (state === 'waiting' || saved !== wanted) {
      await this.variables.upsertAppConfig(app.id, {
        [variables.reach]: wanted,
      });
    }
    if (before.join() !== reached.join()) {
      await this.accesses.update(
        { id: access.id },
        { variables: { ...variables, reached } },
      );
    }
  }

  /**
   * Writes the address, the key and the model where the application reads them.
   * An access that waits is written whatever the database says: it may have
   * taken the values when the cluster did not.
   */
  private async hand(
    access: ModelAccessEntity,
    address: string,
    key: string,
  ): Promise<void> {
    const { application: app, variables, state } = access;
    const isWaiting = state === 'waiting';
    const plain = plainValuesOf(variables, address, access.models[0]);
    const isPlainNew = Object.entries(plain).some(
      ([name, value]) => this.savedValue(app, name) !== value,
    );
    if (isWaiting || isPlainNew) {
      await this.variables.upsertAppConfig(app.id, plain);
    }
    if (isWaiting || this.savedValue(app, variables.key) !== key) {
      await this.variables.upsertAppSecret(app.id, { [variables.key]: key });
    }
  }

  /** Takes back the variables of an access, except the ones `kept` still uses. */
  private async clear(
    app: ApplicationEntity,
    { applicationId, variables }: ModelAccessEntity,
    kept?: AccessVariables,
  ): Promise<void> {
    const { reach, reached = [] } = variables;
    if (reach && reach !== kept?.reach) {
      const left = reachWith(this.savedValue(app, reach), reached, []);
      await this.variables.upsertAppConfig(
        applicationId,
        left ? { [reach]: left } : {},
        left ? [] : [reach],
      );
    }
    const still = new Set(kept ? namesOf(kept) : []);
    const plain = plainNamesOf(variables).filter((name) => !still.has(name));
    if (plain.length) {
      await this.variables.upsertAppConfig(applicationId, {}, plain);
    }
    if (!still.has(variables.key)) {
      await this.variables.upsertAppSecret(applicationId, {}, [variables.key]);
    }
  }

  private savedValue(app: ApplicationEntity, name: string): string | undefined {
    const entry = ((app.env as ApplicationEnvVar[]) ?? []).find(
      (e) => e.name === name && !e.externalSecretRef,
    );
    if (!entry?.secret || !entry.value) return entry?.value;
    try {
      return this.encryption.decrypt(entry.value);
    } catch {
      return undefined;
    }
  }

  private async assertNotTheGateway(app: ApplicationEntity): Promise<void> {
    const gateway = await this.gateways.of(app.clusterId);
    const install = app.metadata?.catalogInstallId;
    if (install && install === gateway?.catalogInstallId) {
      throw new BadRequestException(
        'This is the model gateway: it carries the questions of the applications and asks none itself.',
      );
    }
  }

  private async assertOffered(
    clusterId: string,
    models: string[],
  ): Promise<void> {
    const offered = new Set(
      (await this.sources.offered(clusterId)).flatMap((s) => s.models),
    );
    const unknown = models.filter((model) => !offered.has(model));
    if (unknown.length) {
      throw new BadRequestException(
        `Nothing on this cluster answers for ${unknown.join(', ')}. Ask for the list of models to see what does.`,
      );
    }
  }

  /** A variable somebody already set is not written over: they would lose its value. */
  private variablesAsked(
    app: ApplicationEntity,
    asked: AccessAsked,
    before: ModelAccessEntity | null,
  ): AccessVariables {
    const usual = variablesOf(app.labels);
    const variables = {
      ...usual,
      ...before?.variables,
      ...asked.variables,
      setIn: usual.setIn,
      pasteAs: usual.pasteAs,
    };
    const names = namesOf(variables);
    if (new Set(names).size !== names.length) {
      throw new BadRequestException(
        'The address, the key and the model need a variable each.',
      );
    }
    const ours = new Set(before ? namesOf(before.variables) : []);
    const taken = ((app.env as ApplicationEnvVar[]) ?? [])
      .map((entry) => entry.name)
      .filter((name) => names.includes(name) && !ours.has(name));
    if (taken.length) {
      throw new ConflictException(
        `"${app.name}" already has ${taken.join(', ')}. Remove them, or choose other names.`,
      );
    }
    return variables;
  }

  private newKey(): string {
    return this.encryption.encrypt(
      `sk-flui-${randomBytes(32).toString('hex')}`,
    );
  }

  private async mustHave(applicationId: string): Promise<ModelAccessEntity> {
    const access = await this.of(applicationId);
    if (!access) {
      throw new NotFoundException('This application was given no models.');
    }
    return access;
  }

  private async applicationOf(id: string): Promise<ApplicationEntity> {
    const app = await this.applications.findById(id);
    if (!app) throw new NotFoundException(`Application ${id} not found`);
    return app;
  }
}
