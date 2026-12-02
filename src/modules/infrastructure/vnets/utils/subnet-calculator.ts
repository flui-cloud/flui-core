import {
  cidrsOverlap,
  formatIp,
  Ipv4Cidr,
  parseCidr,
} from '../../networking/wireguard-address-pool';

function blockEnd(cidr: Ipv4Cidr): number {
  return cidr.base + 2 ** (32 - cidr.prefix) - 1;
}

export class SubnetCalculator {
  static parseVNetCIDR(ipRange: string): Ipv4Cidr {
    try {
      return parseCidr(ipRange);
    } catch {
      throw new Error(`Invalid CIDR notation: ${ipRange}`);
    }
  }

  static validateSubnetInRange(
    vnetRange: string,
    subnetRange: string,
  ): boolean {
    try {
      const vnet = this.parseVNetCIDR(vnetRange);
      const subnet = this.parseVNetCIDR(subnetRange);
      return subnet.base >= vnet.base && blockEnd(subnet) <= blockEnd(vnet);
    } catch {
      return false;
    }
  }

  static calculateNextSubnetRange(
    vnetRange: string,
    existingSubnets: string[],
    subnetSize: number = 16,
  ): string | null {
    try {
      const vnet = this.parseVNetCIDR(vnetRange);
      if (subnetSize < vnet.prefix) {
        throw new Error(
          `Subnet size /${subnetSize} must be larger than or equal to VNet size /${vnet.prefix}`,
        );
      }
      if (subnetSize > 32) {
        throw new Error(`Subnet size /${subnetSize} is not an IPv4 prefix`);
      }

      const taken = (existingSubnets ?? [])
        .map((subnet) => {
          try {
            return this.parseVNetCIDR(subnet);
          } catch {
            return null;
          }
        })
        .filter((cidr): cidr is Ipv4Cidr => cidr !== null);

      const size = 2 ** (32 - subnetSize);
      const last = blockEnd(vnet);
      let candidate = vnet.base;
      while (candidate + size - 1 <= last) {
        const range = `${formatIp(candidate)}/${subnetSize}`;
        const clash = taken.find((t) =>
          cidrsOverlap(range, `${formatIp(t.base)}/${t.prefix}`),
        );
        if (!clash) return range;
        const after = blockEnd(clash) + 1;
        candidate = Math.ceil(after / size) * size;
      }
      return null;
    } catch (error) {
      throw new Error(`Failed to calculate next subnet: ${error.message}`);
    }
  }

  static doSubnetsOverlap(range1: string, range2: string): boolean {
    try {
      return cidrsOverlap(range1, range2);
    } catch {
      return false;
    }
  }
}
