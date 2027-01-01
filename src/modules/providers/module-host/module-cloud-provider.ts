import { Logger } from '@nestjs/common';
import { InstanceEntity } from '../../instances/entities/instance.entity';
import { DeleteServerDto } from '../../infrastructure/servers/dto/delete-server.dto';
import { ServerResponseDto } from '../../infrastructure/servers/dto/server-response.dto';
import { SSHKeyDto } from '../../access/dto/ssh-key.dto';
import { NodeSizeDto } from '../dto/node-size.dto';
import { CloudProvider } from '../enums/cloud-provider.enum';
import {
  CreateServerConfig,
  ICloudProvider,
  ProviderVolumeSummary,
  SSHKeyCreationResult,
  ServerCreationResult,
  ServerDeletionResult,
  SshKeyInfo,
} from '../interfaces/cloud-provider.interface';
import {
  AddSubnetConfig,
  AddSubnetResult,
  AttachServerToVNetConfig,
  CreateVNetConfig,
  DeleteSubnetConfig,
  DetachServerFromVNetConfig,
  ServerVNetAttachmentResult,
  VNetCreationResult,
  VNetDeletionResult,
  VNetDetails,
} from '../interfaces/network-provider.interface';
import { ModuleMethod, Ref, SSHKey, Server } from './contract.generated';
import { carriedKey, carriedKeyId } from './carried-key';
import { ModuleCallError } from './module-error';
import { ModuleLeftovers } from './module-leftovers';
import {
  orNothing,
  record,
  refOf,
  savedRef,
  toInstance,
  toNodeSize,
  toServerDto,
  toSSHKeyDto,
  toSubnetInfo,
  toVNet,
  toVolumeSummary,
  unpack,
} from './module-mappers';
import { serverParams } from './module-server-params';
import { ModulePrices } from './module-prices';
import { PricingDto, PricingQueryDto } from '../dto/pricing.dto';
import { ModuleGateway } from './provider-modules';

const OWNED = { 'managed-by': 'flui-cloud' };
const CLUSTER_LABEL = 'flui-cluster-id';

/** The callers ask "is this here?" before using one of these. */
const OPTIONAL: Partial<Record<keyof ModuleCloudProvider, ModuleMethod>> = {
  powerOnServer: 'servers.power',
  powerOffServer: 'servers.power',
  includedTrafficBytes: 'usage.traffic',
  getConsoleOutput: 'console.output',
  consoleUrl: 'console.url',
  rescueForRecovery: 'rescue.enter',
  unrescue: 'rescue.leave',
  rescueStatus: 'rescue.enter',
  listSSHKeys: 'sshKeys.list',
  createVNet: 'networks.create',
  deleteVNet: 'networks.delete',
  getVNet: 'networks.get',
  listVNets: 'networks.list',
  addSubnet: 'networks.addSubnet',
  deleteSubnet: 'networks.deleteSubnet',
  attachServerToVNet: 'networks.attachServer',
  detachServerFromVNet: 'networks.detachServer',
  expandVolume: 'volumes.expand',
  detachVolume: 'volumes.detach',
  deleteVolume: 'volumes.delete',
  listFluiManagedVolumes: 'volumes.list',
  getPricing: 'catalogue.prices',
};

/** What Flui asks of a cloud provider, answered by its module. */
export class ModuleCloudProvider implements ICloudProvider {
  readonly firstScriptOverSsh?: { user: string };
  readonly volumesGoWithServer?: boolean;
  readonly stopCutsPower?: boolean;
  readonly catalogueVersion: string;
  private readonly logger: Logger;
  private readonly provider: CloudProvider;
  private readonly leftovers: ModuleLeftovers;
  private readonly prices: ModulePrices;

  constructor(private readonly module: ModuleGateway) {
    this.provider = module.descriptor.id as CloudProvider;
    this.logger = new Logger(`${module.descriptor.name} module`);
    const { servers, volumes } = module.descriptor;
    this.volumesGoWithServer = volumes?.independent === false;
    this.stopCutsPower = servers?.stopCutsPower === true;
    this.catalogueVersion = module.descriptor.version;
    if (servers?.bootstrap?.method === 'ssh') {
      this.firstScriptOverSsh = { user: servers.initialUser };
    }
    this.leftovers = new ModuleLeftovers(module, this.logger);
    this.prices = new ModulePrices(module);
    for (const [name, method] of Object.entries(OPTIONAL)) {
      if (!module.has(method)) Object.assign(this, { [name]: undefined });
    }
  }

  async testConnection(): ReturnType<ICloudProvider['testConnection']> {
    try {
      const { hosts } = await this.module.call('connection.check', {});
      return { success: true, hosts };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  }

  async listInstances(filters?: {
    clusterId?: string;
  }): Promise<InstanceEntity[]> {
    const [servers, sizes] = await Promise.all([
      this.servers(),
      this.getNodeSizes().catch(() => [] as NodeSizeDto[]),
    ]);
    return servers
      .filter(
        ({ labels }) =>
          !filters?.clusterId || labels[CLUSTER_LABEL] === filters.clusterId,
      )
      .map((server) => toInstance(this.provider, server, sizes));
  }

  async listServersAsDto(): Promise<ServerResponseDto[]> {
    return (await this.servers()).map((server) =>
      toServerDto(this.provider, server),
    );
  }

  async getServerDetailsAsDto(
    serverId: string,
  ): Promise<ServerResponseDto | null> {
    const server = await this.findServer(serverId);
    return server ? toServerDto(this.provider, server) : null;
  }

  async includedTrafficBytes(id: string): Promise<number | null> {
    return (
      (await this.module.call('usage.traffic', { ref: unpack(id) }))
        .includedBytes || null
    );
  }

  async getServerStatus(serverId: string): Promise<string> {
    return (await this.findServer(serverId))?.status ?? 'not-found';
  }

  async hasUnfinishedCreation(config: CreateServerConfig): Promise<boolean> {
    return this.module.unfinished(serverKey(config), 'servers.create');
  }

  async createServer(
    config: CreateServerConfig,
  ): Promise<ServerCreationResult> {
    const key = serverKey(config);
    const { value: server } = await this.leftovers.wholeOrNothing(
      key,
      config.name,
      async () =>
        this.module.run(
          'servers.create',
          key,
          await serverParams(this.module, config, () => this.keys()),
          {
            onProgress: (text) => this.logger.log(`${config.name}: ${text}`),
          },
        ),
    );
    await this.leftovers.reportExtras(key, config.name, server);
    return {
      serverId: server.id,
      ipAddress: server.addresses.public4,
      privateIp: server.addresses.private[0]?.ip,
      status: server.status,
      attachedVolumes: config.attachedVolumes?.length
        ? server.volumes.map((volume) => ({
            volumeId: this.saved(volume),
            devicePath: volume.device,
            sizeGb: volume.sizeGb,
          }))
        : undefined,
    };
  }

  async deleteServer(config: DeleteServerDto): Promise<ServerDeletionResult> {
    const server = await this.findServer(config.server_id);
    if (!config.force && server?.status === 'running') {
      throw new ModuleCallError({
        code: 'invalid_request',
        message: 'Server is running. Use force=true to delete running servers.',
      });
    }
    await this.module.run('servers.delete', `server/${config.server_id}`, {
      ref: server ? refOf(server) : unpack(config.server_id),
    });
    await this.module.forgetMade(server?.labels, 'servers.create');
    return { message: `Server ${config.server_id} deleted` };
  }

  async powerOnServer(serverId: string): Promise<void> {
    await this.power(serverId, 'on');
  }

  async powerOffServer(serverId: string): Promise<void> {
    await this.power(serverId, 'off');
  }

  async getConsoleOutput(serverId: string, lines = 200): Promise<string> {
    const { text } = await this.module.call('console.output', {
      ref: unpack(serverId),
      lines,
    });
    return text;
  }

  async consoleUrl(serverId: string, location: string): Promise<string | null> {
    const { url } = await this.module.call('console.url', {
      ref: { id: serverId, location },
    });
    return url || null;
  }

  async rescueForRecovery(
    serverId: string,
  ): Promise<{ region: string; image: string }> {
    const server = await this.module.call('servers.get', {
      ref: unpack(serverId),
    });
    const { value } = await this.module.run(
      'rescue.enter',
      `rescue/${serverId}`,
      { ref: refOf(server) },
    );
    return { region: server.location ?? '', image: value.system };
  }

  async unrescue(serverId: string, location: string): Promise<void> {
    await this.module.run('rescue.leave', `rescue/${serverId}`, {
      ref: { id: serverId, location },
    });
  }

  async rescueStatus(serverId: string): Promise<string | null> {
    return (await this.findServer(serverId))?.providerStatus ?? null;
  }

  async listSSHKeys(): Promise<SSHKeyDto[]> {
    const keys = (await this.keys()).filter(isOurs);
    return keys.map((key) => toSSHKeyDto(this.provider, key));
  }

  async createSSHKey(
    name: string,
    publicKey: string,
    labels?: Record<string, string>,
  ): Promise<SSHKeyCreationResult> {
    if (!this.module.has('sshKeys.ensure')) {
      return { id: carriedKeyId(name, publicKey) };
    }
    const { key } = await this.module.call('sshKeys.ensure', {
      name,
      publicKey,
      labels: { ...OWNED, ...labels },
    });
    return { id: key.id, fingerprint: key.fingerprint };
  }

  async resolveSSHKeys(keys: SshKeyInfo[]): Promise<string[]> {
    const ids: string[] = [];
    for (const { name, publicKey } of keys) {
      ids.push((await this.createSSHKey(name, publicKey)).id);
    }
    return ids;
  }

  async deleteSSHKey(id: string): Promise<void> {
    if (carriedKey(id) || !this.module.has('sshKeys.delete')) return;
    const key = (await this.keys()).find((one) => one.id === id);
    if (!key) return;
    if (!isMarked(key)) {
      this.logger.warn(
        `SSH key ${key.name} was not made by Flui, so it stays at ${this.module.descriptor.name}.`,
      );
      return;
    }
    await this.module.call('sshKeys.delete', { ref: refOf(key) });
  }

  async getNodeSizes(live = false, location?: string): Promise<NodeSizeDto[]> {
    const { withoutCredential } = this.module.descriptor.machines;
    const { machines } = withoutCredential
      ? await this.module.callOpen('catalogue.machines', { live, location })
      : await this.module.call('catalogue.machines', { live, location });
    return this.prices.completing(machines.map(toNodeSize));
  }

  async getPricing({ region }: PricingQueryDto): Promise<PricingDto> {
    return this.prices.asPricing(region);
  }

  async createVNet(config: CreateVNetConfig): Promise<VNetCreationResult> {
    const location = config.subnets?.[0]?.networkZone ?? config.networkZone;
    if (!location) {
      throw new ModuleCallError({
        code: 'invalid_request',
        message: 'Choose where the private network goes.',
      });
    }
    const key = `network/${location}/${config.name}`;
    const { value } = await this.leftovers.wholeOrNothing(
      key,
      config.name,
      () =>
        this.module.run('networks.create', key, {
          name: config.name,
          range: config.ipRange,
          location,
          subnets: config.subnets?.map((subnet) => ({
            range: subnet.ipRange || undefined,
            location: subnet.networkZone,
          })),
          labels: record(config.labels),
        }),
    );
    return {
      vnetId: this.saved(value),
      ipRange: config.ipRange,
      subnets: value.subnets.map(toSubnetInfo),
    };
  }

  async listVNets(): Promise<VNetDetails[]> {
    const { networks } = await this.module.call('networks.list', {});
    return networks.map((network) => toVNet(this.saved(network), network));
  }

  async getVNet(vnetId: string): Promise<VNetDetails | null> {
    const network = await orNothing(
      this.module.call('networks.get', { ref: unpack(vnetId) }),
    );
    return network ? toVNet(this.saved(network), network) : null;
  }

  async deleteVNet(vnetId: string): Promise<VNetDeletionResult> {
    const network = await this.getVNet(vnetId);
    await this.module.run('networks.delete', `network/${vnetId}`, {
      ref: unpack(vnetId),
    });
    await this.module.forgetMade(network?.labels, 'networks.create');
    return { message: `Private network ${vnetId} deleted` };
  }

  async addSubnet(config: AddSubnetConfig): Promise<AddSubnetResult> {
    const before = config.ipRange ? null : await this.getVNet(config.vnetId);
    const { value } = await this.module.run(
      'networks.addSubnet',
      `subnet/${config.vnetId}/${config.ipRange ?? config.networkZone}`,
      {
        ref: unpack(config.vnetId),
        subnet: {
          range: config.ipRange || undefined,
          location: config.networkZone,
        },
      },
    );
    const added = value.subnets.find((subnet) =>
      config.ipRange
        ? subnet.range === config.ipRange
        : !before?.subnets.some((known) => known.ipRange === subnet.range),
    );
    return {
      subnetId: added?.id,
      ipRange: added?.range ?? config.ipRange ?? '',
      networkZone: added?.location ?? config.networkZone,
      gateway: added?.gateway,
    };
  }

  async deleteSubnet(
    config: DeleteSubnetConfig,
  ): Promise<{ actionId?: number }> {
    const ref = unpack(config.vnetId);
    await this.module.run(
      'networks.deleteSubnet',
      `subnet/${config.vnetId}/${config.ipRange}`,
      { ref, subnet: { range: config.ipRange, location: ref.location ?? '' } },
    );
    return {};
  }

  async attachServerToVNet(
    config: AttachServerToVNetConfig,
  ): Promise<ServerVNetAttachmentResult> {
    const network = unpack(config.vnetId);
    const { value } = await this.module.run(
      'networks.attachServer',
      `link/${config.vnetId}/${config.serverId}`,
      { ref: network, server: unpack(config.serverId) },
    );
    const own = value.addresses.private.find((a) => a.network === network.id);
    return {
      assignedIp: own?.ip ?? value.addresses.private[0]?.ip,
      message: `Server ${config.serverId} connected to ${config.vnetId}`,
    };
  }

  async detachServerFromVNet(
    config: DetachServerFromVNetConfig,
  ): Promise<{ actionId?: number }> {
    await this.module.run(
      'networks.detachServer',
      `link/${config.vnetId}/${config.serverId}`,
      { ref: unpack(config.vnetId), server: unpack(config.serverId) },
    );
    return {};
  }

  async expandVolume(
    volumeId: string,
    sizeGb: number,
  ): Promise<{ actionId?: number }> {
    await this.module.run('volumes.expand', `volume/${volumeId}`, {
      ref: unpack(volumeId),
      sizeGb,
    });
    return {};
  }

  async detachVolume(volumeId: string): Promise<{ actionId?: number }> {
    await this.module.run('volumes.detach', `volume/${volumeId}`, {
      ref: unpack(volumeId),
    });
    return {};
  }

  async deleteVolume(volumeId: string): Promise<void> {
    await this.module.run('volumes.delete', `volume/${volumeId}`, {
      ref: unpack(volumeId),
    });
  }

  async listFluiManagedVolumes(): Promise<ProviderVolumeSummary[]> {
    const { volumes } = await this.module.call('volumes.list', {
      labels: OWNED,
    });
    return volumes.map((volume) => toVolumeSummary(this.saved(volume), volume));
  }

  private async servers(): Promise<Server[]> {
    return (await this.module.call('servers.list', {})).servers;
  }

  private async keys(): Promise<SSHKey[]> {
    return (await this.module.call('sshKeys.list', {})).keys;
  }

  private findServer(serverId: string): Promise<Server | null> {
    return orNothing(
      this.module.call('servers.get', { ref: unpack(serverId) }),
    );
  }

  private async power(serverId: string, to: 'on' | 'off'): Promise<void> {
    await this.module.run('servers.power', `server/${serverId}`, {
      ref: unpack(serverId),
      to,
    });
  }

  private saved(ref: Ref): string {
    return savedRef(this.module.descriptor, ref);
  }
}

/** The same node of the same cluster always has the same key. */
export function serverKey({
  name,
  labels,
}: Pick<CreateServerConfig, 'name' | 'labels'>): string {
  const cluster = labels?.find((l) => l.key === CLUSTER_LABEL)?.value;
  return `server/${cluster ?? 'none'}/${name}`;
}

/** Keys a person added by hand stay out, where the provider can tell. */
const isOurs = (key: SSHKey) => !key.labels || isMarked(key);

const isMarked = ({ labels }: SSHKey) =>
  labels?.['managed-by'] === OWNED['managed-by'] ||
  labels?.['flui-cli'] === 'true';
