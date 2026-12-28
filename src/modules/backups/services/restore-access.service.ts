import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AppRevisionEntity } from '../../applications/entities/app-revision.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationDeployService } from '../../applications/services/application-deploy.service';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import {
  InfrastructureOperationEntity,
  OperationStatus,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import {
  isRestoreKey,
  withoutPrefixedKeys,
} from '../utils/db-restore-checks.util';
import { keysKept } from '../utils/restore-keys.util';

const RESTART_POLL_MS = 3_000;
const RESTART_LIMIT_MS = 15 * 60 * 1000;

/**
 * Takes back from a restored database the keys it was given to read the
 * backups of its source: from what Flui keeps of it, then from the running
 * database, which has them until it starts again without.
 */
@Injectable()
export class RestoreAccessService {
  private readonly logger = new Logger(RestoreAccessService.name);

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly apps: Repository<ApplicationEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    @InjectRepository(AppRevisionEntity)
    private readonly revisions: Repository<AppRevisionEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    private readonly deploys: ApplicationDeployService,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly encryption: EncryptionService,
    private readonly k8s: KubernetesService,
  ) {}

  /** Only the variables are written: the rest of the row may have changed since it was read. */
  async forget(
    prefix: string,
    installId: string,
    appIds: string[],
  ): Promise<void> {
    const install = await this.installs.findOne({ where: { id: installId } });
    if (install?.envOverrides) {
      await this.installs.update(installId, {
        envOverrides: withoutPrefixedKeys(install.envOverrides, prefix),
      });
    }
    for (const id of appIds) {
      const app = await this.apps.findOne({ where: { id } });
      const env = app?.env ?? [];
      if (env.some((e) => isRestoreKey(e.name, prefix))) {
        await this.apps.update(id, {
          env: env.filter((e) => !isRestoreKey(e.name, prefix)),
        });
      }
      const releases = await this.revisions.find({
        where: { applicationId: id },
      });
      for (const release of releases) {
        const kept = release.envSnapshot ?? [];
        if (!kept.some((e) => isRestoreKey(e.name, prefix))) continue;
        await this.revisions.update(release.id, {
          envSnapshot: kept.filter((e) => !isRestoreKey(e.name, prefix)),
          configurationSealed: null,
        });
      }
    }
  }

  /** What to do about it when it did not start again; null when it did. */
  async restart(
    prefix: string,
    appIds: string[],
    userId?: string,
  ): Promise<string | null> {
    for (const id of appIds) {
      let started: boolean;
      try {
        started = await this.restartOne(prefix, id, userId);
      } catch (err: any) {
        return keysKept(err?.message ?? String(err));
      }
      if (!started) {
        return (
          'The data is back, but the new database did not start again without the keys of the backup storage, ' +
          'which it may still hold. Deploy it again to take them away.'
        );
      }
    }
    return null;
  }

  /**
   * A deploy adds and changes the variables of a database, and leaves there the
   * ones it no longer has; what runs beside the database reads all of them.
   */
  private async restartOne(
    prefix: string,
    appId: string,
    userId?: string,
  ): Promise<boolean> {
    const app = await this.apps.findOne({ where: { id: appId } });
    const cluster =
      app && (await this.clusters.findOne({ where: { id: app.clusterId } }));
    if (!app?.imageRef || !cluster?.kubeconfigEncrypted) {
      throw new Error('its cluster or its image is not known');
    }
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    const kept: Array<{ kind: string; name: string; keys: string[] }> = [];
    let started = false;
    try {
      for (const [kind, name] of [
        ['Secret', `${app.slug}-secret`],
        ['ConfigMap', `${app.slug}-config`],
      ]) {
        const found = await this.k8s.getResource(
          kubeconfig,
          kind,
          name,
          app.k8sNamespace,
        );
        const keys = Object.keys(found?.data ?? {}).filter((key) =>
          isRestoreKey(key, prefix),
        );
        if (!keys.length) continue;
        kept.push({ kind, name, keys });
        await this.write(kubeconfig, app, { kind, name, keys }, null);
      }
      started = await this.deployed(appId, app.imageRef, userId).catch(
        (err: any) => {
          this.logger.warn(`${appId} did not start again: ${err?.message}`);
          return false;
        },
      );
    } finally {
      // The one that runs still names them, and would not start without.
      if (!started) {
        for (const each of kept) await this.write(kubeconfig, app, each, '');
      }
    }
    return started;
  }

  private write(
    kubeconfig: string,
    app: ApplicationEntity,
    { kind, name, keys }: { kind: string; name: string; keys: string[] },
    value: '' | null,
  ): Promise<unknown> {
    return this.k8s.mergePatchObject(kubeconfig, {
      apiVersion: 'v1',
      kind,
      metadata: { name, namespace: app.k8sNamespace },
      data: Object.fromEntries(keys.map((key) => [key, value])),
    });
  }

  private async deployed(
    appId: string,
    imageRef: string,
    userId?: string,
  ): Promise<boolean> {
    const deadline = Date.now() + RESTART_LIMIT_MS;
    let operation = await this.deploys.triggerDeployWithImage(
      appId,
      imageRef,
      userId,
    );
    while (Date.now() < deadline) {
      if (operation?.status === OperationStatus.COMPLETED) return true;
      if (!operation || operation.status === OperationStatus.FAILED) {
        return false;
      }
      await new Promise((r) => setTimeout(r, RESTART_POLL_MS));
      operation = await this.operations.findOne({
        where: { id: operation.id },
      });
    }
    return false;
  }
}
