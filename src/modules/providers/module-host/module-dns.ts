import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { DnsProvider } from '../enums/dns-provider.enum';
import {
  CreateDnsRecordConfig,
  DnsRecordInfo,
  DnsRecordType,
  DnsZoneInfo,
  IDnsProvider,
  SetDnsRecordValuesConfig,
  UpdateDnsRecordConfig,
} from '../interfaces/dns-provider.interface';
import { noDnsKey } from '../utils/dns-key.util';
import { NoSavedKeyException } from '../utils/no-saved-key.exception';
import {
  ConnectionForm,
  DNSRecord,
  DNSZone,
  ImmediateMethod,
  ModuleMethods,
} from './contract.generated';
import { SavedCredentials } from './module-connection';
import { ModuleCallError } from './module-error';
import { ModuleGateway } from './provider-modules';

/** The DNS of a provider that came as a module, and how to make a key for it. */
export interface ModuleDnsSource {
  provider: DnsProvider;
  name: string;
  connection: ConnectionForm;
  settlesIn?: number;
  /** The key of the account opens no domains, so it never stands in. */
  keyRequired?: boolean;
  /** The key saved for one use, without falling back to another. */
  saved(purpose: CredentialPurpose): Promise<SavedCredentials>;
  /** With a key that is not saved yet when one is given. */
  open(key?: SavedCredentials): IDnsProvider;
}

/** Null when the module keeps no domains, or does not say how to make a key. */
export function moduleDnsOf(gateway: ModuleGateway): ModuleDnsSource | null {
  const { id, name, dns } = gateway.descriptor;
  if (!dns?.connection || !gateway.has('dns.set')) return null;
  return {
    provider: id as DnsProvider,
    name: dns.name ?? name,
    connection: dns.connection,
    settlesIn: dns.settlesIn,
    keyRequired: dns.keyRequired,
    saved: async (purpose) => {
      if (dns.keyRequired && purpose !== CredentialPurpose.DNS) {
        throw new NoSavedKeyException(noDnsKey(gateway.descriptor));
      }
      return gateway.savedKey(purpose);
    },
    open: (key) => new ModuleDns(gateway, key),
  };
}

/** A module goes by the name of a domain, so here its name is also its id. */
export class ModuleDns implements IDnsProvider {
  constructor(
    private readonly gateway: ModuleGateway,
    private readonly key?: SavedCredentials,
  ) {}

  async listZones(): Promise<DnsZoneInfo[]> {
    const byName = new Map(
      (await this.zones()).map((zone) => [zone.name, zoneInfo(zone)]),
    );
    return [...byName.values()];
  }

  async getZone(zoneId: string): Promise<DnsZoneInfo | null> {
    return this.getZoneByName(zoneId);
  }

  async getZoneByName(name: string): Promise<DnsZoneInfo | null> {
    const wanted = bare(name);
    const found = (await this.zones()).filter((zone) => zone.name === wanted);
    if (found.length > 1) {
      const { descriptor } = this.gateway;
      throw new ModuleCallError({
        code: 'conflict',
        message: `${descriptor.dns?.name ?? descriptor.name} holds the domain ${wanted} more than once. Delete there the copy that is not in use, then try again.`,
      });
    }
    return found.length ? zoneInfo(found[0]) : null;
  }

  async listRecords(zoneId: string): Promise<DnsRecordInfo[]> {
    const { records } = await this.call('dns.records', { zone: zoneId });
    return records.map(recordInfo);
  }

  async getRecord(
    zoneId: string,
    recordId: string,
  ): Promise<DnsRecordInfo | null> {
    const [, name, type] = /^([^/]+)\/([^:]+):/.exec(recordId) ?? [];
    if (!name) return null;
    const { records } = await this.call('dns.records', {
      zone: zoneId,
      name,
      type,
    });
    const found = records.find(({ id }) => id === recordId);
    return found ? recordInfo(found) : null;
  }

  async createRecord(config: CreateDnsRecordConfig): Promise<DnsRecordInfo> {
    return recordInfo(
      await this.call('dns.create', { record: asked(config, '') }),
    );
  }

  async updateRecord(config: UpdateDnsRecordConfig): Promise<DnsRecordInfo> {
    return recordInfo(
      await this.call('dns.update', {
        record: asked(config, config.recordId),
      }),
    );
  }

  async deleteRecord(zoneId: string, recordId: string): Promise<void> {
    const blank = { name: '', type: '', value: '', ttl: 0 };
    await this.call('dns.delete', {
      record: { ...blank, id: recordId, zone: zoneId },
    });
  }

  async setRecordValues(
    config: SetDnsRecordValuesConfig,
  ): Promise<DnsRecordInfo[]> {
    const { zoneId, name, type, values, ttl, labels } = config;
    const { records } = await this.call('dns.set', {
      zone: zoneId,
      name: name || '@',
      type,
      values,
      ttl,
      labels,
    });
    return records.map(recordInfo);
  }

  async bulkCreateRecords(
    zoneId: string,
    records: CreateDnsRecordConfig[],
  ): Promise<DnsRecordInfo[]> {
    const made: DnsRecordInfo[] = [];
    for (const record of records) {
      made.push(await this.createRecord({ ...record, zoneId }));
    }
    return made;
  }

  async testConnection(): Promise<{ success: boolean; error?: string }> {
    try {
      await this.listZones();
      return { success: true };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  }

  private async zones(): Promise<DNSZone[]> {
    return (await this.call('dns.zones', {})).zones;
  }

  private call<M extends ImmediateMethod>(
    method: M,
    params: ModuleMethods[M]['params'],
  ): Promise<ModuleMethods[M]['result']> {
    return this.gateway.callForDns(method, params, this.key);
  }
}

const bare = (name: string) => name.replace(/\.$/, '').toLowerCase();

function zoneInfo({ name, ttl, records, status }: DNSZone): DnsZoneInfo {
  return { zoneId: name, name, ttl, recordCount: records, status };
}

function recordInfo(record: DNSRecord): DnsRecordInfo {
  const { id, zone, name, type, value, ttl, labels } = record;
  return {
    recordId: id,
    zoneId: zone,
    name,
    type: type as DnsRecordType,
    value,
    ttl,
    ...(labels ? { labels } : {}),
  };
}

function asked(config: CreateDnsRecordConfig, id: string): DNSRecord {
  const { zoneId, name, type, value, ttl = 0, labels } = config;
  return { id, zone: zoneId, name: name || '@', type, value, ttl, labels };
}
