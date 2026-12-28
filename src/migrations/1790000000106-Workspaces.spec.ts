import { migrations } from './index';
import { Workspaces1790000000106 } from './1790000000106-Workspaces';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new Workspaces1790000000106()[direction]({
    query: async (q: string) => {
      sql.push(q.replace(/\s+/g, ' ').trim());
    },
  } as never);
  return sql;
};

describe('Workspaces1790000000106', () => {
  it('is applied', () => {
    expect(migrations).toContain(Workspaces1790000000106);
  });

  it('gives one appointment one run, and one Workspace one backup at a time', async () => {
    const up = (await run('up')).join('\n');
    expect(up).toContain('UNIQUE ("jobId", "dueAt")');
    expect(up).toContain(`("sourceId") WHERE "status" = 'running'`);
    expect(up).toContain('UNIQUE ("clusterId", "uid")');
  });

  it('keeps a Workspace whose owner goes, so that it can be taken down, and the backups of one that goes', async () => {
    const up = (await run('up')).join('\n');
    expect(up).toMatch(
      /"FK_workspaces_owner" FOREIGN KEY \("ownerUserId"\) REFERENCES "users"\("id"\) ON DELETE SET NULL/,
    );
    expect(up).toMatch(
      /"FK_workspace_copies_workspace" FOREIGN KEY \("workspaceId"\) REFERENCES "workspaces"\("id"\) ON DELETE SET NULL/,
    );
  });

  it('closes the keys of the Workspaces before it forgets which they are', async () => {
    const down = await run('down');
    const revoke = down.findIndex((q) => q.includes('SET "revoked" = true'));
    const drop = down.findIndex((q) =>
      q.includes('DROP TABLE IF EXISTS "workspaces"'),
    );
    expect(revoke).toBeGreaterThanOrEqual(0);
    expect(drop).toBeGreaterThan(revoke);
  });
});
