import { migrations } from './index';
import { AppIdentityEmail1790000000053 } from './1790000000053-AppIdentityEmail';

const capture = async (run: (q: never) => Promise<void>) => {
  const sql: string[] = [];
  const query = async (q: string) => {
    sql.push(q);
  };
  await run({ query } as never);
  return sql;
};

describe('AppIdentityEmail1790000000053', () => {
  it('adds the per-install table, counts sends per install and widens the category', async () => {
    const sql = await capture((q) => new AppIdentityEmail1790000000053().up(q));
    expect(sql).toHaveLength(4);
    expect(sql[0]).toContain(
      'CREATE TABLE IF NOT EXISTS "app_identity_email_provider"',
    );
    expect(sql[0]).toContain('"encryptedSigningKey" text');
    expect(sql[0]).not.toMatch(/"signingKey"/);
    expect(sql[1]).toContain('ADD COLUMN IF NOT EXISTS "installId" uuid');
    expect(sql[2]).toContain('CREATE INDEX IF NOT EXISTS');
    expect(sql[3]).toContain('"category" TYPE character varying(64)');
  });

  it('leaves the system identity email row alone', async () => {
    const sql = await capture((q) => new AppIdentityEmail1790000000053().up(q));
    expect(sql.join('\n')).not.toContain('"identity_email_provider"');
  });

  it('runs last, right after the database imports migration', () => {
    const at = migrations.indexOf(AppIdentityEmail1790000000053);
    expect(migrations[at - 1].name).toBe('DbImports1790000000052');
    expect(at).toBe(migrations.length - 1);
  });
});
