import { migrations } from './index';
import { PushDevices1790000000104 } from './1790000000104-PushDevices';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new PushDevices1790000000104()[direction]({
    query: async (q: string) => {
      sql.push(q.replace(/\s+/g, ' ').trim());
    },
  } as never);
  return sql;
};

describe('PushDevices1790000000104', () => {
  it('is applied', () => {
    expect(migrations).toContain(PushDevices1790000000104);
  });

  it('ties a browser to one sign-in, and goes with it and with the person', async () => {
    const up = (await run('up')).join('\n');
    expect(up).toContain('UNIQUE ("sessionId")');
    expect(up).toContain('UNIQUE ("endpointHash")');
    expect(up).toContain('REFERENCES "web_sessions"("id") ON DELETE CASCADE');
    expect(up).toContain('REFERENCES "users"("id") ON DELETE CASCADE');
  });

  it('touches no other table on the way back', async () => {
    expect(await run('down')).toEqual(['DROP TABLE IF EXISTS "push_devices"']);
  });
});
