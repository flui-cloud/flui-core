import { monthlyPrice } from '../pricing/server-price.core';
import { Logger } from '@nestjs/common';
import { macroRegionOf } from '@flui-cloud/infra';
import {
  CredentialType,
  ProviderCredentials,
} from '../../management/entities/credentials.entity';
import { ValidationResultDto } from '../../management/dto/validation-result.dto';
import { ProviderCapabilities } from '../../management/entities/provider-capabilities.entity';
import { ProviderRegion } from '../../management/entities/provider-region.entity';
import { HaTopology } from '../core/ha-topology';
import { NodeTopology } from '../core/node-topology';
import {
  IProviderCapabilitiesService,
  InstanceTypeInfo,
  ProviderInfo,
} from '../interfaces/provider-capabilities.interface';
import { FirewallRules, KnownLocation, Location } from './contract.generated';
import { savedGuide, savedName, savedTogether } from './module-connection';
import { toNodeSize } from './module-mappers';
import { ModuleGateway } from './provider-modules';

type Backend = ProviderCapabilities['firewall']['backend'];

const FIREWALL: Record<string, Backend> = {
  host: 'host-nftables',
  managed: 'managed-api',
};

/** What a provider can do, read from its module's descriptor. */
export class ModuleCapabilities implements IProviderCapabilitiesService {
  private readonly logger: Logger;

  constructor(private readonly module: ModuleGateway) {
    this.logger = new Logger(`${module.descriptor.name} module`);
  }

  /** Without an account, the locations the module knows by itself. */
  async getAvailableRegions(): Promise<ProviderRegion[]> {
    try {
      const { locations } = await this.module.call('connection.check', {});
      if (locations.length) return locations.map(toRegion);
    } catch (error) {
      this.logger.warn(
        `Could not read the locations of this account: ${(error as Error).message}`,
      );
    }
    return this.knownRegions();
  }

  async getSupportedInstanceTypes(): Promise<InstanceTypeInfo[]> {
    const { machines } = await this.module.callOpen('catalogue.machines', {});
    const { currency } = this.getStaticCapabilities().pricing;
    return machines.map((machine) => {
      const { prices, description, ...size } = toNodeSize(machine);
      const month = monthlyPrice({ prices, disk: size.disk });
      return {
        id: size.id,
        name: size.name,
        description,
        cpu: size.cores,
        memory: size.memory,
        disk: size.disk,
        bandwidth: 0,
        pricing: month
          ? {
              hourly: Number(prices[0].priceHourly.net),
              monthly: month.total,
              currency,
            }
          : undefined,
        available: machine.offers.some((offer) => offer.orderable),
      };
    });
  }

  async getProviderInfo(): Promise<ProviderInfo> {
    const { id, name, description, links, connection } = this.module.descriptor;
    return {
      id,
      name: id,
      displayName: name,
      description,
      logoUrl: `/api/v1/management/providers/${id}/logo`,
      websiteUrl: links.website,
      documentationUrl: links.documentation,
      accessKeyDocumentationUrl: links.credentials,
      pricingUrl: links.pricing,
      supportUrl: links.support,
      credentialFields: {
        type: this.credentialType(),
        supportsExpiry: connection.expires,
        guide: savedGuide(this.module.descriptor),
        fields: connection.fields.map((field) => ({
          key: savedName(this.module.descriptor, field),
          label: field.label,
          providerLabel: field.providerLabel,
          hint: field.hint,
          secret: field.secret,
          required: field.required,
          format: field.format === 'text' ? undefined : field.format,
        })),
      },
      dnsZoneDelegation: links.dnsDelegation
        ? { delegationGuideUrl: links.dnsDelegation }
        : undefined,
    };
  }

  /** The locations travel back with the answer: they are chosen before the account is saved. */
  async validateCredentials(
    credentials: ProviderCredentials,
  ): Promise<ValidationResultDto> {
    const { descriptor } = this.module;
    const saved = savedTogether(descriptor)
      ? (credentials.fields ?? {})
      : (credentials as unknown as Record<string, string | undefined>);
    const missing = descriptor.connection.fields.filter(
      (field) => field.required && !saved[savedName(descriptor, field)],
    );
    const unknown = Object.keys(credentials.fields ?? {}).filter(
      (key) => !descriptor.connection.fields.some((field) => field.key === key),
    );
    if (unknown.length) {
      return {
        success: false,
        message: `${descriptor.name} does not ask for: ${unknown.join(', ')}`,
      };
    }
    if (missing.length) {
      return {
        success: false,
        message: `${missing.map((field) => field.label).join(' and ')} required.`,
      };
    }
    try {
      const report = await this.module.check(saved);
      return {
        success: true,
        message: 'Credentials are valid',
        details: {
          apiAccess: true,
          regionsDiscovered: report.locations.length,
          warnings: report.warnings.map((warning) => warning.message),
        },
        availableRegions: report.locations.map(toRegion),
      };
    } catch (error) {
      return { success: false, message: (error as Error).message };
    }
  }

  getLogo(): Buffer {
    return Buffer.from(this.module.descriptor.logo.data, 'base64');
  }

  getLogoContentType(): string {
    return this.module.descriptor.logo.type;
  }

  haTopologies(): HaTopology[] {
    return (this.module.descriptor.highAvailability ?? []).map((layout) => ({
      ...layout,
      zones: layout.zones as HaTopology['zones'],
    }));
  }

  /** A region named without a zone stands for its first one. */
  nodeTopology(location: string | null | undefined): NodeTopology | null {
    const wanted = location?.trim().toLowerCase();
    if (!wanted) return null;
    const placed = (this.module.descriptor.locations ?? []).filter(
      (known) => known.zone && known.region,
    );
    const found =
      placed.find((known) => known.id.toLowerCase() === wanted) ??
      placed.find((known) => known.region?.toLowerCase() === wanted);
    return found?.zone && found.region
      ? { zone: found.zone, region: found.region }
      : null;
  }

  getStaticCapabilities(): ProviderCapabilities {
    const { networks, billing, firewall, machines, servers, dns, volumes } =
      this.module.descriptor;
    return {
      supportedInstanceTypes: [],
      supportedRegions: [],
      credentialType: this.credentialType(),
      features: {
        loadBalancers: false,
        privateNetworking: !!networks,
        snapshots: false,
        backups: true,
        dnsZones: !!dns,
        nodeProvisioning: this.module.has('servers.create'),
      },
      pricing: {
        currency: billing?.currency ?? 'EUR',
        billingCycle: billing?.cycle === 'monthly' ? 'monthly' : 'hourly',
        minimumCost: Number(billing?.minimumHourly ?? 0),
      },
      firewall: firewallOf(firewall),
      vnetTopology: networks
        ? {
            scope: networks.scope === 'global' ? 'global' : 'regional',
            zones: networks.zones.map((zone) => ({
              id: zone.id,
              displayName: zone.name,
              coveredRegions: zone.locations,
            })),
            supportsSubnets: networks.subnets,
            subnetPerZone: networks.subnetPerZone,
            supportsRoutes: false,
            sharedAddressSpace: networks.sharedAddressSpace,
            vnetIpRange: prefixes(networks.range),
            subnetIpRange: prefixes(networks.subnetRange),
          }
        : null,
      vnetRequired: !!networks?.required,
      crossClusterAllowed: false,
      supportsFluiManagedVNet: false,
      hasLiveAvailability: machines.liveAvailability,
      smallestVolumeGb: volumes?.minGb,
      ownAddresses: servers?.publicAddress === 'none' || undefined,
    };
  }

  async getCapabilities(): Promise<ProviderCapabilities> {
    const [regions, types] = await Promise.all([
      this.getAvailableRegions(),
      this.getSupportedInstanceTypes(),
    ]);
    return {
      ...this.getStaticCapabilities(),
      supportedInstanceTypes: types.map((type) => type.id),
      supportedRegions: regions,
    };
  }

  private knownRegions(): ProviderRegion[] {
    return (this.module.descriptor.locations ?? [])
      .filter((known) => known.name)
      .map(toRegion);
  }

  /** How the values are saved, which existing installations already decided. */
  private credentialType(): CredentialType {
    if (savedTogether(this.module.descriptor)) return CredentialType.FIELDS;
    const saved = new Set(
      this.module.descriptor.connection.fields.map((field) => field.savedAs),
    );
    if (saved.has('accessKey')) return CredentialType.ACCESS_KEY_SECRET;
    if (saved.has('bearerToken')) return CredentialType.BEARER_TOKEN;
    return saved.has('apiKey')
      ? CredentialType.API_KEY
      : CredentialType.USER_PASSWORD;
  }
}

function firewallOf(rules: FirewallRules): ProviderCapabilities['firewall'] {
  const backend = FIREWALL[rules.backend] ?? 'none';
  return {
    backend,
    managedEdge: backend === 'managed-api',
    supportsSshAllowlist: rules.allowlistSsh,
    belongsToNetwork: rules.belongsTo === 'network' || undefined,
    coversPrivateTraffic: rules.coversPrivateTraffic || undefined,
  };
}

const prefixes = ({ min, max }: { min: number; max: number }) => ({
  minPrefix: min,
  maxPrefix: max,
});

function toRegion(place: Location | KnownLocation): ProviderRegion {
  const name = place.name ?? place.id;
  const label = place.country ? `${name}, ${place.country}` : name;
  return {
    id: place.id,
    name,
    displayName: label,
    location: label,
    available: 'available' in place ? place.available : true,
    country: place.country,
    countryCode: place.countryCode,
    macroRegion: macroRegionOf(place.countryCode) ?? undefined,
    latitude: place.latitude,
    longitude: place.longitude,
  };
}
