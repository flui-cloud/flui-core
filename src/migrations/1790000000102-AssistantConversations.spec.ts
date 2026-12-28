import { migrations } from './index';
import { AssistantConversations1790000000102 } from './1790000000102-AssistantConversations';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new AssistantConversations1790000000102()[direction]({
    query: async (q: string) => {
      sql.push(q.replace(/\s+/g, ' ').trim());
    },
  } as never);
  return sql;
};

describe('AssistantConversations1790000000102', () => {
  it('is applied', () => {
    expect(migrations).toContain(AssistantConversations1790000000102);
  });

  it('keeps titles and messages sealed, and goes with the person or the project', async () => {
    const up = (await run('up')).join('\n');
    expect(up).toContain('"titleSealed"');
    expect(up).toContain('"stateSealed"');
    expect(up).not.toMatch(/"(title|messages|state)" /);
    expect(up).toContain('REFERENCES "users"("id") ON DELETE CASCADE');
    expect(up).toContain('REFERENCES "projects"("id") ON DELETE CASCADE');
  });

  it('touches no other table on the way back', async () => {
    expect(await run('down')).toEqual([
      'DROP TABLE IF EXISTS "assistant_conversations"',
    ]);
  });
});
