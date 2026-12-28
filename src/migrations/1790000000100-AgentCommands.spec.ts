import { migrations } from './index';
import { AgentCommands1790000000100 } from './1790000000100-AgentCommands';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new AgentCommands1790000000100()[direction]({
    query: async (q: string) => {
      sql.push(q.replace(/\s+/g, ' ').trim());
    },
  } as never);
  return sql;
};

describe('AgentCommands1790000000100', () => {
  it('is applied', () => {
    expect(migrations).toContain(AgentCommands1790000000100);
  });

  it('lapses what was asked before anything could run it, and grants nothing', async () => {
    const up = await run('up');
    expect(up).toContain(
      `UPDATE "action_proposals" SET "status" = 'EXPIRED' WHERE "status" IN ('PENDING', 'APPROVED')`,
    );
    expect(up.join('\n')).not.toMatch(/INSERT INTO|"revokedAt" = NULL/);
  });

  it('goes back without leaving an approval to spend, or a bounded permission without its bound', async () => {
    const down = await run('down');
    const at = (part: string) => down.findIndex((q) => q.includes(part));
    expect(at(`SET "status" = 'CONSUMED'`)).toBeGreaterThanOrEqual(0);
    expect(at(`SET "revokedAt" = now()`)).toBeGreaterThanOrEqual(0);
    expect(at(`SET "revokedAt" = now()`)).toBeLessThan(
      at(`DROP COLUMN IF EXISTS "limits"`),
    );
  });
});
