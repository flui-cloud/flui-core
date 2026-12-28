import { migrations } from './index';
import { Inbox1790000000103 } from './1790000000103-Inbox';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new Inbox1790000000103()[direction]({
    query: async (q: string) => {
      sql.push(q.replace(/\s+/g, ' ').trim());
    },
  } as never);
  return sql;
};

describe('Inbox1790000000103', () => {
  it('is applied', () => {
    expect(migrations).toContain(Inbox1790000000103);
  });

  it('keeps one item per person and topic, and goes with the person', async () => {
    const up = (await run('up')).join('\n');
    expect(up).toContain('UNIQUE ("topicKey", "recipientUserId")');
    expect(up).toContain('REFERENCES "users"("id") ON DELETE CASCADE');
  });

  it('touches no other table on the way back', async () => {
    expect(await run('down')).toEqual(['DROP TABLE IF EXISTS "inbox_items"']);
  });
});
