import { migrations } from './index';
import { ServerNames1790000000079 } from './1790000000079-ServerNames';

describe('ServerNames1790000000079', () => {
  it('adds one table, takes it back, and is registered', async () => {
    const sql: string[] = [];
    const runner = {
      query: async (q: string) => {
        sql.push(q);
      },
    } as never;
    await new ServerNames1790000000079().up(runner);
    await new ServerNames1790000000079().down(runner);
    expect(sql).toHaveLength(2);
    expect(sql[0]).toContain('CREATE TABLE IF NOT EXISTS "server_names"');
    expect(sql[1]).toBe('DROP TABLE IF EXISTS "server_names"');
    expect(migrations).toContain(ServerNames1790000000079);
  });
});
