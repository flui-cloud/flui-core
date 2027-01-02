import { randomBytes } from 'node:crypto';
import { ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApplicationEnvVar } from '../applications/interfaces/source-config.interface';
import { ApplicationsRepository } from '../applications/repositories/applications.repository';
import { NO_WORKER_CODE } from '../applications/utils/no-worker.util';
import { CatalogInstallEntity } from '../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../catalog/enums/catalog-install-status.enum';
import { CatalogInstallRepository } from '../catalog/repositories/catalog-install.repository';
import { CatalogInstallerService } from '../catalog/services/catalog-installer.service';
import { ClusterNodeEntity } from '../infrastructure/clusters/entities/cluster-node.entity';
import { hasNoWorker } from '../infrastructure/clusters/utils/no-worker.util';
import { ProjectsService } from '../projects/projects.service';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import { ClusterReach } from './cluster-reach.service';
import { GatewayClient } from './gateway-client';
import {
  gatewayChanges,
  GatewaySetup,
  setupFingerprint,
} from './model-access.core';
import { ModelGatewayEntity } from './model-gateway.entity';

const GATEWAY_APP = 'litellm';
const COMPONENT = 'litellm';
const MASTER_KEY = 'LITELLM_MASTER_KEY';
/** Its project, which belongs to the installation rather than to whoever asked first. */
const PROJECT = 'ai-models';

const COMING = [CatalogInstallStatus.PENDING, CatalogInstallStatus.INSTALLING];

export type GatewayState =
  | { state: 'starting' }
  | { state: 'running'; server: ApplicationEntity }
  | { state: 'failed'; reason: string };

@Injectable()
export class ModelGatewayService {
  constructor(
    @InjectRepository(ModelGatewayEntity)
    private readonly gateways: Repository<ModelGatewayEntity>,
    @InjectRepository(ClusterNodeEntity)
    private readonly nodes: Repository<ClusterNodeEntity>,
    private readonly installer: CatalogInstallerService,
    private readonly installs: CatalogInstallRepository,
    private readonly applications: ApplicationsRepository,
    private readonly projects: ProjectsService,
    private readonly encryption: EncryptionService,
    private readonly reach: ClusterReach,
  ) {}

  all(): Promise<ModelGatewayEntity[]> {
    return this.gateways.find();
  }

  of(clusterId: string): Promise<ModelGatewayEntity | null> {
    return this.gateways.findOne({ where: { clusterId } });
  }

  /** The gateway of a cluster, installed the first time an application needs one. */
  async ensure(
    clusterId: string,
    asked: {
      userId?: string;
      userEmail?: string;
      allowOnControlServer?: boolean;
    },
  ): Promise<ModelGatewayEntity> {
    const existing = await this.of(clusterId);
    const install = existing && (await this.installOf(existing));
    if (install && install.status !== CatalogInstallStatus.FAILED) {
      if (install.status === CatalogInstallStatus.UNINSTALLING) {
        throw new ConflictException(
          'The model gateway of this cluster is being removed. Try again when it is gone.',
        );
      }
      return existing;
    }

    const onControlServer = await hasNoWorker(this.nodes, clusterId);
    if (onControlServer && !asked.allowOnControlServer) {
      throw new ConflictException({
        code: NO_WORKER_CODE,
        message:
          'The model gateway keeps its data on one server, and the only server of this cluster is the one that runs Flui. Allow it to run there, or add a server.',
      });
    }
    if (install) await this.installer.uninstall(install.id, asked.userId);

    const { project } = await this.projects.placementFor({ userId: PROJECT });
    const made = await this.installer.install(
      GATEWAY_APP,
      {
        clusterId,
        projectId: project.id,
        displayName: 'Model gateway',
        skipEndpoint: true,
        allowMasterPlacement: onControlServer,
        userInputs: {
          UI_USERNAME: 'admin',
          UI_PASSWORD: randomBytes(24).toString('hex'),
        },
      },
      asked.userId,
      asked.userEmail,
    );
    const row = {
      clusterId,
      catalogInstallId: made.install.id,
      appliedSetup: null,
    };
    await this.gateways.upsert(row, ['clusterId']);
    return this.of(clusterId);
  }

  async look(gateway: ModelGatewayEntity): Promise<GatewayState> {
    const install = await this.installOf(gateway);
    if (!install || install.status === CatalogInstallStatus.UNINSTALLING) {
      return {
        state: 'failed',
        reason:
          'The model gateway of this cluster was removed. Give the application its models again to install another.',
      };
    }
    if (COMING.includes(install.status)) return { state: 'starting' };
    const server = (
      await this.applications.findByCatalogInstall(install.id)
    ).find((app) => app.metadata?.composedComponent === COMPONENT);
    if (install.status === CatalogInstallStatus.FAILED || !server) {
      return {
        state: 'failed',
        reason:
          'The model gateway of this cluster could not be installed. Its page in the applications says why.',
      };
    }
    return { state: 'running', server };
  }

  /** What an application of the cluster calls. */
  addressOf(server: ApplicationEntity): string {
    return `http://${server.slug}-svc.${server.k8sNamespace}.svc.cluster.local:${server.port}/v1`;
  }

  privateAddressesOf(server: ApplicationEntity): Promise<string[]> {
    return this.reach.addressesOf(server);
  }

  async apply(
    gateway: ModelGatewayEntity,
    server: ApplicationEntity,
    setup: GatewaySetup,
  ): Promise<void> {
    const wanted = setupFingerprint(setup);
    if (gateway.appliedSetup === wanted) return;
    await this.ask(server, async (client) =>
      client.apply(gatewayChanges(setup, await client.present())),
    );
    await this.gateways.update(
      { id: gateway.id, catalogInstallId: gateway.catalogInstallId },
      { appliedSetup: wanted },
    );
  }

  ask<T>(
    server: ApplicationEntity,
    work: (client: GatewayClient) => Promise<T>,
  ): Promise<T> {
    const key = ((server.env as ApplicationEnvVar[]) ?? []).find(
      (entry) => entry.name === MASTER_KEY,
    );
    if (!key?.value) {
      throw new ConflictException('The model gateway has no key of its own.');
    }
    return this.reach.through(server, server.port, (address) =>
      work(new GatewayClient(address, this.encryption.decrypt(key.value))),
    );
  }

  async remove(gateway: ModelGatewayEntity, userId?: string): Promise<void> {
    const install = await this.installOf(gateway);
    if (install) await this.installer.uninstall(install.id, userId);
    await this.gateways.delete({ id: gateway.id });
  }

  private async installOf(
    gateway: ModelGatewayEntity,
  ): Promise<CatalogInstallEntity | null> {
    const install = await this.installs.findById(gateway.catalogInstallId);
    return install && install.status !== CatalogInstallStatus.UNINSTALLED
      ? install
      : null;
  }
}
