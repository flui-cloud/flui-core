import { migrations } from './index';
import { ClusterAgentToken1790000000075 } from './1790000000075-ClusterAgentToken';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new ClusterAgentToken1790000000075()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql.join('\n');
};

describe('ClusterAgentToken1790000000075', () => {
  it('leaves every cluster that exists without a token of its own for workers, and takes it back', async () => {
    const up = await run('up');
    expect(up).toContain('ADD COLUMN IF NOT EXISTS "k3sAgentTokenEncrypted"');
    expect(up).not.toMatch(/NOT NULL|DEFAULT|UPDATE/);
    expect(await run('down')).toContain(
      'DROP COLUMN IF EXISTS "k3sAgentTokenEncrypted"',
    );
  });

  it('runs after every migration of the last release', () => {
    expect(migrations.indexOf(ClusterAgentToken1790000000075)).toBeGreaterThan(
      migrations.findIndex((m) => m.name === 'SandboxSleep1790000000070'),
    );
  });
});
