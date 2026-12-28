import { migrations } from './index';
import { Operators1790000000105 } from './1790000000105-Operators';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new Operators1790000000105()[direction]({
    query: async (q: string) => {
      sql.push(q.replace(/\s+/g, ' ').trim());
    },
  } as never);
  return sql;
};

describe('Operators1790000000105', () => {
  it('is applied', () => {
    expect(migrations).toContain(Operators1790000000105);
  });

  it('lets one event be one run, and one application or Operator have one run at a time', async () => {
    const up = (await run('up')).join('\n');
    expect(up).toContain('UNIQUE ("operatorId", "eventKey")');
    expect(up).toContain(`("applicationId") WHERE "status" = 'running'`);
    expect(up).toContain(`("operatorId") WHERE "status" = 'running'`);
    expect(up).toContain('REFERENCES "users"("id") ON DELETE CASCADE');
  });

  it('closes the keys of the Operators before it forgets which they are', async () => {
    const down = await run('down');
    const revoke = down.findIndex((q) => q.includes('SET "revoked" = true'));
    const drop = down.findIndex((q) =>
      q.includes('DROP TABLE IF EXISTS "agent_operators"'),
    );
    expect(revoke).toBeGreaterThanOrEqual(0);
    expect(drop).toBeGreaterThan(revoke);
  });
});
