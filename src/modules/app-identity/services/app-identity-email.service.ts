import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource, IsNull, Repository } from 'typeorm';
import {
  withAdvisoryLock,
  withAdvisoryLockWaiting,
} from '../../common/leadership/advisory-lock';
import { KeyStorageService } from '../../access/services/key-storage.service';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import {
  ClusterEntity,
  isControlClusterType,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { IN_CLUSTER_API_URL } from '../../dns/utils/gateway-forward-auth-address.util';
import {
  AppIdentityEmailProviderEntity,
  AppIdentityEmailReason,
} from '../../mail/entities/app-identity-email-provider.entity';
import { IdentityEmailReason } from '../../mail/entities/identity-email-provider.entity';
import {
  IdentityEmailSetupService,
  IdentityEmailState,
  IdentityEmailStatus,
  IdentitySender,
  identityEmailState,
} from '../../mail/services/identity-email-setup.service';
import {
  IdentityEmailReceipt,
  IdentityEmailService,
  IdentityMailSource,
} from '../../mail/services/identity-email.service';
import { appIdentityEmailLimits } from '../../mail/services/identity-email-limit.service';
import { convergeEmailProvider } from '../../mail/utils/identity-email-provider.util';
import { describeError } from '../../mail/utils/mail-error.util';
import {
  IDENTITY_COMPONENT,
  IDENTITY_KEY_VAR,
  IdentityPoolResolver,
} from './identity-pool.resolver';

export const APP_IDENTITY_EMAIL_PATH = '/api/v1/identity/email/installs';
const LOCK_PREFIX = 'mail-identity-email-provider:';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AppIdentityEmailStatus
  extends Omit<IdentityEmailStatus, 'reason'> {
  installId: string;
  reason: AppIdentityEmailReason | null;
}

export interface AppIdentityMailState {
  state: IdentityEmailState;
  reason: AppIdentityEmailReason | null;
}

export function appIdentityEmailEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    (env.MAIL_IDENTITY_APP_INSTALLS ?? '').trim().toLowerCase() !== 'false'
  );
}

/**
 * Where an identity install posts its mail. Beside the API (the control
 * cluster) the in-cluster address; on another cluster the API's public
 * address, which the signature alone protects. Never from a workstation
 * unless asked, so a local API does not repoint a live install at itself.
 */
export function appIdentityEmailEndpoint(
  installId: string,
  onControlCluster: boolean,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const path = `${APP_IDENTITY_EMAIL_PATH}/${installId}`;
  const override = (env.IDENTITY_EMAIL_APP_ENDPOINT_BASE ?? '').trim();
  if (override) return `${withoutTrailingSlash(override)}${path}`;
  if (!env.KUBERNETES_SERVICE_HOST) return null;
  if (onControlCluster) return `${IN_CLUSTER_API_URL}${path}`;
  const publicApi = withoutTrailingSlash(
    env.PUBLIC_API_URL ||
      env.FLUI_API_ENDPOINT ||
      env.API_BASE_URL ||
      env.WEBHOOK_BASE_URL ||
      '',
  );
  return publicApi ? `${publicApi}${path}` : null;
}

function withoutTrailingSlash(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end--;
  return url.slice(0, end);
}

function iso(value: Date | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * Sign-in mail for the identity installs Flui manages: each one gets its own
 * HTTP email provider pointing at Flui, with its own signing key, sender name
 * and ceilings. The system identity provider is never touched from here.
 */
@Injectable()
export class AppIdentityEmailService {
  private readonly logger = new Logger(AppIdentityEmailService.name);

  constructor(
    @InjectRepository(AppIdentityEmailProviderEntity)
    private readonly repo: Repository<AppIdentityEmailProviderEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    private readonly resolver: IdentityPoolResolver,
    private readonly system: IdentityEmailSetupService,
    private readonly identityEmail: IdentityEmailService,
    private readonly keys: KeyStorageService,
    private readonly dataSource: DataSource,
  ) {}

  @Cron(process.env.MAIL_IDENTITY_SYNC_CRON || CronExpression.EVERY_HOUR)
  async tick(): Promise<void> {
    let servers: ApplicationEntity[];
    try {
      servers = await this.identityServers();
    } catch (error) {
      this.logger.warn(
        `[mail] identity installs not listed: ${describeError(error)}`,
      );
      return;
    }
    const live = new Set(
      servers.map((s) => s.metadata?.catalogInstallId as string),
    );
    for (const row of await this.repo.find()) {
      if (!live.has(row.installId)) {
        await this.forget(row.installId).catch(() => undefined);
      }
    }
    for (const installId of live) {
      await this.ensureQuietly(installId);
    }
  }

  /** Converge one install unless another copy of the API already is. Never throws. */
  async ensureQuietly(installId: string): Promise<void> {
    try {
      await withAdvisoryLock(this.dataSource, LOCK_PREFIX + installId, () =>
        this.converge(installId),
      );
    } catch (error) {
      this.logger.warn(
        `[mail] identity install ${installId} email provider not synced: ${describeError(error)}`,
      );
    }
  }

  async sync(installId: string): Promise<AppIdentityEmailStatus> {
    await this.resolver.server(installId);
    await withAdvisoryLockWaiting(
      this.dataSource,
      LOCK_PREFIX + installId,
      () => this.converge(installId),
    );
    return this.status(installId);
  }

  async status(installId: string): Promise<AppIdentityEmailStatus> {
    await this.resolver.server(installId);
    const row = await this.row(installId);
    const mailProvider = await this.system
      .status()
      .then((s) => s.mailProvider)
      .catch(() => null);
    return {
      installId,
      state: identityEmailState(row),
      reason: row?.reason ?? null,
      mailProvider,
      providerId: row?.providerId ?? null,
      active: row?.active ?? false,
      endpoint: row?.endpoint ?? null,
      lastSyncAt: iso(row?.lastSyncAt),
      lastSyncError: row?.lastSyncError ?? null,
      lastDeliveryAt: iso(row?.lastDeliveryAt),
      lastErrorAt: iso(row?.lastErrorAt),
      lastError: row?.lastError ?? null,
    };
  }

  async mailState(installId: string): Promise<AppIdentityMailState> {
    const row = await this.row(installId);
    return { state: identityEmailState(row), reason: row?.reason ?? null };
  }

  /**
   * Whether mail from this install will leave now, converging first when it
   * is not active yet: the first invitation after an install must not be the
   * one that finds out nobody pointed it at Flui.
   */
  async readyToSend(installId: string): Promise<AppIdentityMailState> {
    const before = await this.mailState(installId);
    if (before.state === 'active') return before;
    try {
      await withAdvisoryLockWaiting(
        this.dataSource,
        LOCK_PREFIX + installId,
        () => this.converge(installId),
      );
    } catch (error) {
      this.logger.warn(
        `[mail] identity install ${installId} email provider not synced: ${describeError(error)}`,
      );
    }
    return this.mailState(installId);
  }

  receive(
    installId: string,
    signature: string | undefined,
    raw: string | Buffer,
    body: unknown,
  ): Promise<IdentityEmailReceipt> {
    return this.identityEmail.receiveFromInstall(
      this.source(installId),
      signature,
      raw,
      body,
    );
  }

  async forget(installId: string): Promise<void> {
    await this.repo.delete({ installId });
  }

  private source(installId: string): IdentityMailSource {
    return {
      installId,
      limits: () => appIdentityEmailLimits(),
      signingKey: async () =>
        UUID.test(installId)
          ? this.signingKeyOf(await this.row(installId), true)
          : null,
      sender: () => this.sender(installId),
      recordDelivery: () =>
        this.patch(installId, { lastDeliveryAt: new Date(), reason: null }),
      recordFailure: (message, reason) =>
        this.patch(installId, {
          lastErrorAt: new Date(),
          lastError: message.slice(0, 500),
          ...(reason ? { reason } : {}),
        }),
    };
  }

  /** The system sender's address, under the install's own name. */
  private async sender(
    installId: string,
  ): Promise<IdentitySender | { reason: IdentityEmailReason }> {
    const sender = await this.system.sender();
    if ('reason' in sender) return sender;
    const install = await this.installs.findOne({
      where: { id: installId, deletedAt: IsNull() },
    });
    const name = install?.displayName?.trim();
    return name ? { ...sender, name } : sender;
  }

  private async converge(installId: string): Promise<void> {
    if (!appIdentityEmailEnabled()) return this.leave(installId, 'disabled');

    let server: ApplicationEntity;
    try {
      server = await this.resolver.server(installId);
    } catch (error) {
      if (error instanceof NotFoundException) return this.forget(installId);
      throw error;
    }
    if (!server.env?.some((e) => e.name === IDENTITY_KEY_VAR)) {
      return this.leave(installId, 'unmanaged');
    }

    const cluster = await this.clusters.findOne({
      where: { id: server.clusterId },
    });
    const endpoint = appIdentityEmailEndpoint(
      installId,
      isControlClusterType(cluster?.clusterType),
    );
    if (!endpoint) return this.leave(installId, 'endpoint_unknown');

    const sender = await this.system.sender();
    if ('reason' in sender) return this.leave(installId, sender.reason);
    if (!(await this.system.senderReady(sender.email))) {
      return this.leave(installId, 'sender_not_ready');
    }

    let pool;
    try {
      ({ pool } = await this.resolver.resolve(installId));
    } catch {
      return this.leave(installId, 'identity_provider_unreachable');
    }

    try {
      const row = await this.row(installId);
      const { providerId, signingKey } = await convergeEmailProvider(
        pool,
        endpoint,
        {
          providerId: row?.providerId ?? null,
          signingKey: this.signingKeyOf(row),
        },
      );
      await this.patch(installId, {
        providerId,
        endpoint,
        encryptedSigningKey: this.keys.encryptKeyToString(signingKey),
        active: true,
        reason: null,
        lastSyncAt: new Date(),
        lastSyncError: null,
      });
    } catch (error) {
      const message = describeError(error);
      this.logger.warn(
        `[mail] identity install ${installId} email provider sync failed: ${message}`,
      );
      await this.patch(installId, {
        reason: 'sync_failed',
        lastSyncAt: new Date(),
        lastSyncError: message.slice(0, 500),
      });
    }
  }

  private signingKeyOf(
    row: AppIdentityEmailProviderEntity | null,
    onlyActive = false,
  ): string | null {
    if (!row?.encryptedSigningKey || (onlyActive && !row.active)) return null;
    try {
      return this.keys.decryptKeyFromString(row.encryptedSigningKey);
    } catch {
      return null;
    }
  }

  private identityServers(): Promise<ApplicationEntity[]> {
    return this.applications
      .createQueryBuilder('a')
      .where(`a.metadata ->> 'composedComponent' = :c`, {
        c: IDENTITY_COMPONENT,
      })
      .andWhere(`a.metadata ->> 'catalogInstallId' IS NOT NULL`)
      .andWhere({ deletedAt: IsNull() })
      .getMany();
  }

  private async leave(
    installId: string,
    reason: AppIdentityEmailReason,
  ): Promise<void> {
    await this.patch(installId, { reason, lastSyncAt: new Date() });
  }

  private row(
    installId: string,
  ): Promise<AppIdentityEmailProviderEntity | null> {
    return this.repo.findOne({ where: { installId } });
  }

  private async patch(
    installId: string,
    fields: Partial<AppIdentityEmailProviderEntity>,
  ): Promise<void> {
    await this.repo.upsert({ installId, ...fields }, ['installId']);
  }
}
