import { DnsProviders1790000000360 } from './1790000000360-DnsProviders';
import { migrations } from './index';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new DnsProviders1790000000360()[direction]({
    query: async (q: string) => {
      sql.push(q);
    },
  } as never);
  return sql;
};

describe('DnsProviders1790000000360', () => {
  it('is applied', () => {
    expect(migrations).toContain(DnsProviders1790000000360);
  });

  it('opens the list of a domain and of its copies, keeping what they hold', async () => {
    const opened = (await run('up')).filter((q) => q.startsWith('ALTER'));
    expect(opened).toHaveLength(2);
    for (const q of opened) expect(q).toContain('USING "dnsProvider"::text');
  });

  it('gives the closed lists back with every provider they had', async () => {
    const made = (await run('down')).filter((q) => q.startsWith('CREATE'));
    expect(made).toHaveLength(2);
    for (const q of made) {
      expect(q).toContain(`ENUM('hetzner', 'scaleway', 'none')`);
    }
  });
});
