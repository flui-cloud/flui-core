import { migrations } from './index';
import { StorageKinds1790000000340 } from './1790000000340-StorageKinds';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new StorageKinds1790000000340()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('StorageKinds1790000000340', () => {
  it('is applied', () => {
    expect(migrations).toContain(StorageKinds1790000000340);
  });

  it('keeps what the column holds', async () => {
    expect((await run('up'))[0]).toContain('USING "provider"::text');
  });

  it('gives the closed list back with every kind it had', async () => {
    expect((await run('down'))[0]).toContain(
      `ENUM('hetzner_object_storage', 'scaleway_object_storage', 'minio', 'generic_s3', 'ovh_object_storage')`,
    );
  });
});
