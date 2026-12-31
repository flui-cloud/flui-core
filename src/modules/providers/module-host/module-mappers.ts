import { HOURS_A_MONTH } from '../pricing/server-price.core';
import { InstanceEntity } from '../../instances/entities/instance.entity';
import { InstanceStatus } from '../../instances/entities/instance-status.enum';
import { ServerResponseDto } from '../../infrastructure/servers/dto/server-response.dto';
import { NodeSizeDto, NodeSizePriceDto } from '../dto/node-size.dto';
import { CloudProvider } from '../enums/cloud-provider.enum';
import { SSHKeyDto } from '../../access/dto/ssh-key.dto';
import {
  Label,
  ProviderVolumeSummary,
} from '../interfaces/cloud-provider.interface';
import {
  VNetDetails,
  VNetSubnetInfo,
} from '../interfaces/network-provider.interface';
import {
  Descriptor,
  Machine,
  Network,
  Offer,
  Ref,
  Server,
  ServerStatus,
  Subnet,
  SSHKey,
  Volume,
} from './contract.generated';
import { ModuleCallError } from './module-error';

const INSTANCE_STATUS: Record<ServerStatus, InstanceStatus> = {
  creating: InstanceStatus.PROVISIONING,
  starting: InstanceStatus.STARTING,
  running: InstanceStatus.RUNNING,
  stopping: InstanceStatus.STOPPING,
  stopped: InstanceStatus.STOPPED,
  rebuilding: InstanceStatus.REBUILDING,
  deleting: InstanceStatus.DELETING,
  error: InstanceStatus.ERROR,
  unknown: InstanceStatus.UNKNOWN,
};

/** An id Flui saved, with its place in front where the provider needs it. */
export function unpack(saved: string): Ref {
  const at = saved.indexOf('/');
  return at < 1
    ? { id: saved }
    : { location: saved.slice(0, at), id: saved.slice(at + 1) };
}

/** Kept with its place only where it cannot be found again without. */
export function savedRef(
  { locatedIds }: Pick<Descriptor, 'locatedIds'>,
  { id, location }: Ref,
): string {
  return locatedIds && location ? `${location}/${id}` : id;
}

/** What a call answers, or null when the provider no longer has the thing. */
export async function orNothing<T>(call: Promise<T>): Promise<T | null> {
  try {
    return await call;
  } catch (error) {
    if (error instanceof ModuleCallError && error.code === 'not_found') {
      return null;
    }
    throw error;
  }
}

export function refOf({ id, location, data }: Ref): Ref {
  return { id, location, data };
}

export function record(labels?: Label[]): Record<string, string> | undefined {
  return labels && Object.fromEntries(labels.map((l) => [l.key, l.value]));
}

export function toSubnetInfo(subnet: Subnet): VNetSubnetInfo {
  return {
    id: subnet.id,
    ipRange: subnet.range,
    networkZone: subnet.location,
    gateway: subnet.gateway || undefined,
  };
}

export function toVNet(id: string, network: Network): VNetDetails {
  return {
    id,
    name: network.name,
    ipRange: network.range,
    subnets: network.subnets.map(toSubnetInfo),
    routes: [],
    attachedServerIds: network.servers,
    labels: network.labels,
    created: network.createdAt,
  };
}

export function toServerDto(
  provider: CloudProvider,
  server: Server,
): ServerResponseDto {
  const createdAt = new Date(server.createdAt ?? 0);
  return {
    id: server.id,
    name: server.name,
    provider,
    provider_resource_id: server.id,
    server_type: server.machine,
    architecture: server.architecture ?? null,
    location: server.location ?? '',
    status: server.status,
    public_ip: server.addresses.public4,
    private_ip: server.addresses.private[0]?.ip,
    created_at: createdAt,
    updated_at: createdAt,
    labels: Object.entries(server.labels).map(([key, value]) => ({
      key,
      value,
    })),
  };
}

export function toInstance(
  provider: CloudProvider,
  server: Server,
  sizes: NodeSizeDto[],
): InstanceEntity {
  const size = sizes.find((one) => one.id === server.machine);
  const address = server.addresses.public4 ?? server.addresses.private[0]?.ip;
  return Object.assign(new InstanceEntity(), {
    name: server.name,
    displayName: server.name,
    provider,
    providerId: server.id,
    status: INSTANCE_STATUS[server.status] ?? InstanceStatus.UNKNOWN,
    dataCenter: server.location ?? 'unknown',
    region: server.location ?? 'unknown',
    regionName: '',
    cpuCores: size?.cores ?? 0,
    ramMb: (size?.memory ?? 0) * 1024,
    diskMb: (size?.disk ?? 0) * 1024,
    architecture: server.architecture ?? null,
    osType: null,
    ipConfig: {
      v4: address ? { ip: address, gateway: '', netmaskCidr: 32 } : undefined,
    },
    productType: server.machine || 'unknown',
    productName: size?.description ?? '',
    defaultUser: 'root',
    additionalIps: [],
    metadata: {
      labels: server.labels,
      privateIp: server.addresses.private[0]?.ip,
    },
  });
}

const aMonthOf = (hourly: string) =>
  String(Math.round(Number(hourly) * HOURS_A_MONTH * 100) / 100);

function toPrices({ location, hourly, monthly }: Offer): NodeSizePriceDto[] {
  if (!hourly) return [];
  const gross = hourly.gross ?? hourly.net;
  return [
    {
      location,
      priceHourly: { net: hourly.net, gross },
      priceMonthly: {
        net: monthly?.net ?? aMonthOf(hourly.net),
        gross: monthly?.gross ?? monthly?.net ?? aMonthOf(gross),
      },
    },
  ];
}

/** A price the provider does not give stays out: zero would read as free. */
export function toNodeSize(machine: Machine): NodeSizeDto {
  const deprecated = !!machine.deprecation;
  const offers = machine.offers.filter((offer) => offer.orderable);
  return {
    id: machine.id,
    name: machine.id,
    label: machine.name === machine.id ? undefined : machine.name,
    description:
      machine.description ||
      `${machine.vcpu} vCPU, ${machine.memoryGb} GB RAM, ${machine.disk.gb} GB ${machine.disk.kind}`,
    cores: machine.vcpu,
    memory: machine.memoryGb,
    disk: machine.disk.gb,
    smallestDisk: machine.disk.smallestGb,
    storageType: machine.disk.kind === 'network' ? 'network' : 'local',
    cpuType: machine.cpu === 'dedicated' ? 'dedicated' : 'shared',
    architecture: machine.architecture,
    deprecated,
    bareMetal: machine.bareMetal,
    managedFirewall: machine.managedFirewall,
    supportsHourlyBilling: offers.every((o) => o.hourly || !o.monthly),
    prices: offers.flatMap(toPrices),
    locations: offers.map((offer, id) => ({
      id,
      name: offer.location,
      deprecation: offer.deprecation
        ? {
            unavailable_after: offer.deprecation.unavailableAt ?? '',
            announced: offer.deprecation.announcedAt ?? '',
          }
        : null,
    })),
    availability: offers.map((offer) => ({
      location: offer.location,
      available: offer.available ?? true,
      availabilityKnown: offer.available !== undefined,
      deprecated: deprecated || !!offer.deprecation,
      zones: offer.zones,
    })),
  };
}

export function toSSHKeyDto(provider: CloudProvider, key: SSHKey): SSHKeyDto {
  return {
    id: key.id,
    name: key.name,
    publicKey: key.publicKey ?? '',
    fingerprint: key.fingerprint ?? '',
    type: key.publicKey?.split(' ')[0] ?? 'unknown',
    createdAt: new Date(key.createdAt ?? 0),
    source: provider,
    providerKeyId: key.id,
    isActive: true,
    autoGenerated: false,
    tags: key.labels,
  };
}

export function toVolumeSummary(
  volumeId: string,
  volume: Volume,
): ProviderVolumeSummary {
  return {
    volumeId,
    name: volume.name,
    sizeGb: volume.sizeGb,
    region: volume.location,
    attachedServerId: volume.server ?? null,
    device: volume.device,
    labels: volume.labels,
    createdAt: volume.createdAt,
  };
}
