import { migrations } from './index';
import { RevisionArtifacts1790000000076 } from './1790000000076-RevisionArtifacts';

const COLUMNS = [
  'imageDigest',
  'imageDigestCheckedAt',
  'imageDigestReads',
  'recordsImage',
  'containerImages',
  'configurationSealed',
];

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new RevisionArtifacts1790000000076()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql.join('\n');
};

describe('RevisionArtifacts1790000000076', () => {
  it('leaves every release already recorded as it is, and takes the columns back', async () => {
    const up = await run('up');
    const down = await run('down');
    for (const column of COLUMNS) {
      expect(up).toContain(`ADD COLUMN IF NOT EXISTS "${column}"`);
      expect(down).toContain(`DROP COLUMN IF EXISTS "${column}"`);
    }
    expect(up).toMatch(/"images" ADD COLUMN IF NOT EXISTS "imageDigest"/);
    expect(down).toMatch(/"images" DROP COLUMN IF EXISTS "imageDigest"/);
    expect(up).toContain('CREATE INDEX IF NOT EXISTS');
    expect(down).toContain('DROP INDEX IF EXISTS');
    expect(up).not.toMatch(/DEFAULT|NOT NULL|UPDATE/);
  });

  it('is registered', () => {
    expect(migrations).toContain(RevisionArtifacts1790000000076);
  });
});
