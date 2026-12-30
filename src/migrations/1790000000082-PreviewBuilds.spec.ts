import { migrations } from './index';
import { PreviewBuilds1790000000082 } from './1790000000082-PreviewBuilds';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new PreviewBuilds1790000000082()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('PreviewBuilds1790000000082', () => {
  it('only makes tables of its own', async () => {
    const up = await run('up');
    expect(up).toHaveLength(3);
    for (const query of up) {
      expect(query).toMatch(/^CREATE (TABLE|UNIQUE INDEX) IF NOT EXISTS/);
    }
  });

  it('takes them back, with the logins the version before does not know', async () => {
    expect(await run('down')).toEqual([
      'DROP TABLE IF EXISTS "preview_builds"',
      'DROP TABLE IF EXISTS "preview_workflows"',
      `DELETE FROM "registry_credentials" WHERE "kind" = 'preview'`,
    ]);
  });

  it('is registered after the tables it refers to', () => {
    const at = migrations.indexOf(PreviewBuilds1790000000082);
    const before = migrations.findIndex(
      (m) => m.name === 'StackInstanceSnapshot1790000000081',
    );
    expect(before).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(before);
  });
});
