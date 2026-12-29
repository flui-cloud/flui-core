import { Repository } from 'typeorm';
import { SteppedMethod } from './contract.generated';
import { RecordCipher } from './file-operation-store';
import {
  DRIVER_LEASE_MS,
  ExpectedPosition,
  OperationRecord,
  OperationStore,
} from './operation-runner';
import { ProviderOperationEntity } from './provider-operation.entity';

/** The API's journal. One copy of the API at a time carries an operation on. */
export class DatabaseOperationStore implements OperationStore {
  constructor(
    private readonly rows: Repository<ProviderOperationEntity>,
    private readonly cipher: RecordCipher,
  ) {}

  async load(
    key: string,
    method: SteppedMethod,
  ): Promise<OperationRecord | undefined> {
    const row = await this.rows.findOneBy({ key, method });
    return row
      ? (JSON.parse(this.cipher.open(row.recordSealed)) as OperationRecord)
      : undefined;
  }

  async create(record: OperationRecord): Promise<boolean> {
    const { raw } = await this.rows
      .createQueryBuilder()
      .insert()
      .values({
        key: record.key,
        method: record.method,
        provider: record.provider,
        ...this.position(record),
      })
      .orIgnore()
      .returning('"key"')
      .execute();
    return raw.length === 1;
  }

  async replace(
    record: OperationRecord,
    expected: ExpectedPosition,
  ): Promise<boolean> {
    const { affected } = await this.rows
      .createQueryBuilder()
      .update()
      .set({
        ...this.position(record),
        drivenUntil: record.driver
          ? () => `now() + interval '${DRIVER_LEASE_MS} milliseconds'`
          : null,
      })
      .where('"key" = :key AND "method" = :method', {
        key: record.key,
        method: record.method,
      })
      .andWhere('"step" = :step AND "attempt" = :attempt', {
        step: expected.step,
        attempt: expected.attempt,
      })
      .andWhere(
        '("driver" IS NULL OR "driver" = :holder OR "drivenUntil" < now())',
        { holder: expected.by },
      )
      .execute();
    return affected === 1;
  }

  async forget(key: string, method: SteppedMethod): Promise<void> {
    await this.rows.delete({ key, method });
  }

  private position(record: OperationRecord) {
    return {
      state: record.state,
      step: record.step,
      attempt: record.attempt,
      driver: record.driver ?? null,
      recordSealed: this.cipher.seal(JSON.stringify(record)),
    };
  }
}
