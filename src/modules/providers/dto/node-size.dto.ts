// Generic DTO for node sizes - no dependencies on other modules
export class PriceDetailDto {
  net: string;
  gross: string;
}

/** What a server is charged beside itself. Absent when its price covers it, null when it is charged and no price can be read. */
export class PriceExtrasDto {
  /** Its public address, for a month. */
  address?: PriceDetailDto | null;
  /** Its system disk, for a GB and a month. */
  diskPerGb?: PriceDetailDto | null;
}

export class NodeSizePriceDto {
  location: string;
  priceHourly: PriceDetailDto;
  priceMonthly: PriceDetailDto;
  extras?: PriceExtrasDto;
}

export class DeprecationInfoDto {
  unavailable_after: string;
  announced: string;
}

export class NodeSizeLocationDto {
  id: number;
  name: string;
  deprecation: DeprecationInfoDto | null;
}

export class NodeSizeLocationAvailabilityDto {
  location: string;
  available: boolean;
  deprecated: boolean;
  /**
   * Whether `available` was actually asked of the provider.
   *
   * "We do not track this" and "there is none" are opposite answers, and a
   * screen that renders the first as the second tells the reader something
   * false. Hetzner publishes per-datacentre stock and sets this true; OVH
   * publishes nothing an OpenStack credential can read, so it says so rather
   * than promising. Optional, and absent means known: a consumer that ignores
   * it behaves exactly as before.
   */
  availabilityKnown?: boolean;
  /**
   * The availability zones of the location that sell this size, where the
   * provider says so per zone. Absent when it does not: every zone may.
   */
  zones?: string[];
}

export class NodeSizeDto {
  id: string;
  /** What Flui orders the size by and keeps on a cluster. */
  name: string;
  /** How a person reads it, where the provider's code is hard to. */
  label?: string;
  description: string;
  cores: number;
  memory: number; // GB
  disk: number; // GB
  /** The least the provider makes, where a person chooses the size of the disk. */
  smallestDisk?: number;
  storageType: 'local' | 'network';
  cpuType: 'shared' | 'dedicated';
  architecture: 'x86' | 'arm';
  deprecated: boolean;
  /** Physical dedicated server (e.g. Scaleway Elastic Metal). Distinct from cpuType='dedicated' which is a dedicated vCPU on a shared host. */
  bareMetal: boolean;
  /** Flui can keep a firewall around a node of this type — the provider's own (Security Groups) or, where the provider has none usable, one on the host. False for bare metal servers on most providers. */
  managedFirewall: boolean;
  /** Pay-as-you-go hourly billing available. False = monthly commitment only → not suitable for autoscale. */
  supportsHourlyBilling: boolean;
  prices: NodeSizePriceDto[];
  locations: NodeSizeLocationDto[];
  availability?: NodeSizeLocationAvailabilityDto[];
}
