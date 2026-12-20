import {
  CreateDnsRecordConfig,
  DnsRecordInfo,
  DnsZoneInfo,
  IDnsProvider,
  SetDnsRecordValuesConfig,
  UpdateDnsRecordConfig,
} from '../interfaces/dns-provider.interface';

/**
 * A Flui zone kept inside a larger zone of the provider: `stage.example.com`
 * living in `example.com`. Callers keep naming records relative to the Flui
 * zone (`api`, `*.cluster`, `@`); the provider is spoken to relative to its own
 * zone (`api.stage`, `*.cluster.stage`, `stage`). Listing keeps only the records
 * that belong under the Flui zone. Record ids pass through untouched.
 */
export class ZoneScopedDnsProvider implements IDnsProvider {
  private readonly suffix: string;

  constructor(
    private readonly inner: IDnsProvider,
    zoneName: string,
    providerZoneName: string,
  ) {
    const zone = trimDot(zoneName).toLowerCase();
    const parent = trimDot(providerZoneName).toLowerCase();
    if (!zone.endsWith(`.${parent}`)) {
      throw new Error(`${zoneName} is not a name inside ${providerZoneName}`);
    }
    this.suffix = zone.slice(0, -(parent.length + 1));
  }

  toProvider(name: string): string {
    const n = trimDot(name);
    return n === '' || n === '@' ? this.suffix : `${n}.${this.suffix}`;
  }

  fromProvider(name: string): string | null {
    const n = trimDot(name).toLowerCase();
    if (n === this.suffix) return '@';
    return n.endsWith(`.${this.suffix}`)
      ? trimDot(name).slice(0, -(this.suffix.length + 1))
      : null;
  }

  listZones(): Promise<DnsZoneInfo[]> {
    return this.inner.listZones();
  }

  getZone(zoneId: string): Promise<DnsZoneInfo | null> {
    return this.inner.getZone(zoneId);
  }

  getZoneByName(name: string): Promise<DnsZoneInfo | null> {
    return this.inner.getZoneByName(name);
  }

  async listRecords(zoneId: string): Promise<DnsRecordInfo[]> {
    return this.scoped(await this.inner.listRecords(zoneId));
  }

  async getRecord(
    zoneId: string,
    recordId: string,
  ): Promise<DnsRecordInfo | null> {
    const record = await this.inner.getRecord(zoneId, recordId);
    return record ? (this.scoped([record])[0] ?? null) : null;
  }

  async createRecord(config: CreateDnsRecordConfig): Promise<DnsRecordInfo> {
    return this.back(
      await this.inner.createRecord({
        ...config,
        name: this.toProvider(config.name),
      }),
    );
  }

  async updateRecord(config: UpdateDnsRecordConfig): Promise<DnsRecordInfo> {
    return this.back(
      await this.inner.updateRecord({
        ...config,
        name: this.toProvider(config.name),
      }),
    );
  }

  deleteRecord(zoneId: string, recordId: string): Promise<void> {
    return this.inner.deleteRecord(zoneId, recordId);
  }

  async setRecordValues(
    config: SetDnsRecordValuesConfig,
  ): Promise<DnsRecordInfo[]> {
    const records = await this.inner.setRecordValues({
      ...config,
      name: this.toProvider(config.name),
    });
    return records.map((r) => this.back(r));
  }

  async bulkCreateRecords(
    zoneId: string,
    records: CreateDnsRecordConfig[],
  ): Promise<DnsRecordInfo[]> {
    const created = await this.inner.bulkCreateRecords(
      zoneId,
      records.map((r) => ({ ...r, name: this.toProvider(r.name) })),
    );
    return created.map((r) => this.back(r));
  }

  testConnection(): Promise<{ success: boolean; error?: string }> {
    return this.inner.testConnection();
  }

  private scoped(records: DnsRecordInfo[]): DnsRecordInfo[] {
    const out: DnsRecordInfo[] = [];
    for (const record of records) {
      const name = this.fromProvider(record.name);
      if (name !== null) out.push({ ...record, name });
    }
    return out;
  }

  private back(record: DnsRecordInfo): DnsRecordInfo {
    return { ...record, name: this.fromProvider(record.name) ?? record.name };
  }
}

function trimDot(name: string): string {
  return name.trim().replace(/\.$/, '');
}
