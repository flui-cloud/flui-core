import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import axios from 'axios';
import { In, IsNull, Repository } from 'typeorm';
import { KeyStorageService } from '../access/services/key-storage.service';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApplicationStatus } from '../applications/enums/application-status.enum';
import { ApplicationEnvVar } from '../applications/interfaces/source-config.interface';
import { CatalogInstallStatus } from '../catalog/enums/catalog-install-status.enum';
import { CatalogInstallRepository } from '../catalog/repositories/catalog-install.repository';
import { InferenceConnectionRepository } from '../inference/repositories/inference-connection.repository';
import { InferenceClientService } from '../inference/services/inference-client.service';
import { InferenceResolverService } from '../inference/services/inference-resolver.service';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import { ClusterReach } from './cluster-reach.service';
import { ModelOrigin } from './model-access.core';

/** Catalog applications that answer like OpenAI does, and the variable that holds their key. */
const ENGINES: Record<string, { key?: string }> = {
  ollama: {},
  vllm: { key: 'VLLM_API_KEY' },
  'llama-cpp': { key: 'LLAMA_API_KEY' },
};

const LIST_TIMEOUT_MS = 10_000;

export interface ModelSource extends ModelOrigin {
  kind: 'provider' | 'application';
  label: string;
  country: string | null;
  connectionId: string | null;
  application: ApplicationEntity | null;
  /** What was known of its models the last time somebody asked. */
  known: string[];
}

export interface OfferedSource {
  kind: ModelSource['kind'];
  label: string;
  country: string | null;
  connectionId: string | null;
  applicationId: string | null;
  models: string[];
  problem: string | null;
}

@Injectable()
export class ModelSourcesService {
  private readonly logger = new Logger(ModelSourcesService.name);

  constructor(
    private readonly connections: InferenceConnectionRepository,
    private readonly keys: KeyStorageService,
    private readonly client: InferenceClientService,
    private readonly resolver: InferenceResolverService,
    private readonly installs: CatalogInstallRepository,
    private readonly encryption: EncryptionService,
    private readonly reach: ClusterReach,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
  ) {}

  /** Everything the applications of a cluster can be given, without asking anybody. */
  async of(clusterId: string): Promise<ModelSource[]> {
    const accounts: ModelSource[] = [];
    for (const c of await this.connections.findOfInstallation()) {
      const prefix = c.prefix ?? c.id;
      const secret = this.readable(prefix, () =>
        this.keys.decryptKeyFromString(c.encrypted_api_key),
      );
      if (secret === undefined) continue;
      accounts.push({
        kind: 'provider',
        prefix,
        label: c.label,
        country: c.country,
        connectionId: c.id,
        address: withoutSlash(c.base_url),
        secret,
        application: null,
        known: c.models ?? [],
      });
    }
    return [...accounts, ...(await this.onCluster(clusterId))];
  }

  private async onCluster(clusterId: string): Promise<ModelSource[]> {
    const engineOf = new Map<string, string>();
    for (const install of await this.installs.listByCluster(clusterId)) {
      const slug = install.definition?.slug;
      const id = install.applicationIds?.[0];
      if (!id || !slug || !(slug in ENGINES)) continue;
      if (install.status !== CatalogInstallStatus.RUNNING) continue;
      engineOf.set(id, slug);
    }
    if (!engineOf.size) return [];
    const apps = await this.applications.find({
      where: { id: In([...engineOf.keys()]), deletedAt: IsNull() },
    });
    const found: ModelSource[] = [];
    for (const app of apps.filter((one) => one.port)) {
      const secret = this.readable(app.slug, () =>
        this.keyOf(app, ENGINES[engineOf.get(app.id)].key),
      );
      if (secret === undefined) continue;
      found.push({
        kind: 'application',
        prefix: app.slug,
        label: app.name,
        country: null,
        connectionId: null,
        address: `http://${app.slug}-svc.${app.k8sNamespace}.svc.cluster.local:${app.port}/v1`,
        secret,
        application: app,
        known: [],
      });
    }
    return found;
  }

  /** One key that cannot be read takes its own models away, and nobody else's. */
  private readable<T>(prefix: string, read: () => T): T | undefined {
    try {
      return read();
    } catch {
      this.logger.warn(`The key of ${prefix} can no longer be read.`);
      return undefined;
    }
  }

  /** The same, with the models each one has right now. */
  async offered(clusterId: string): Promise<OfferedSource[]> {
    return Promise.all(
      (await this.of(clusterId)).map(async (source) => {
        const { models, problem } = await this.modelsOf(source);
        return {
          kind: source.kind,
          label: source.label,
          country: source.country,
          connectionId: source.connectionId,
          applicationId: source.application?.id ?? null,
          models: models.map((model) => `${source.prefix}/${model}`).sort(),
          problem,
        };
      }),
    );
  }

  /**
   * Providers Flui could ask for answers with the key it builds servers with.
   * That key never leaves for a cluster: an application only ever needs one
   * that can do nothing else.
   */
  async withheld(): Promise<string[]> {
    const found: string[] = [];
    for (const provider of this.resolver.inferenceCapableProviders()) {
      const { sharesComputeCredentials } =
        this.resolver.getInferenceCapability(provider);
      if (
        sharesComputeCredentials &&
        (await this.resolver.hasNativeCredential(provider))
      ) {
        found.push(provider);
      }
    }
    return found;
  }

  private async modelsOf(
    source: ModelSource,
  ): Promise<{ models: string[]; problem: string | null }> {
    try {
      const { application } = source;
      if (!application) {
        return {
          models: await this.client.listAllModelIds(
            source.address,
            source.secret ?? '',
          ),
          problem: null,
        };
      }
      if (application.status !== ApplicationStatus.RUNNING) {
        return { models: [], problem: 'It is not running.' };
      }
      return {
        models: await this.askOnCluster(application, source.secret),
        problem: null,
      };
    } catch (error) {
      this.logger.warn(
        `The models of ${source.prefix} could not be read: ${(error as Error).message}`,
      );
      return {
        models: source.known,
        problem: 'It did not answer when asked for its models.',
      };
    }
  }

  private askOnCluster(
    app: ApplicationEntity,
    secret: string | null,
  ): Promise<string[]> {
    return this.reach.through(app, app.port, async (address) => {
      const { data } = await axios.get<{ data?: { id: string }[] }>(
        `${address}/v1/models`,
        {
          timeout: LIST_TIMEOUT_MS,
          maxRedirects: 0,
          headers: secret ? { Authorization: `Bearer ${secret}` } : {},
        },
      );
      return (data.data ?? []).map((model) => model.id);
    });
  }

  private keyOf(app: ApplicationEntity, name?: string): string | null {
    if (!name) return null;
    const found = ((app.env as ApplicationEnvVar[]) ?? []).find(
      (entry) => entry.name === name,
    );
    if (!found?.value) return null;
    return found.secret ? this.encryption.decrypt(found.value) : found.value;
  }
}

const withoutSlash = (address: string): string => address.replace(/\/$/, '');
