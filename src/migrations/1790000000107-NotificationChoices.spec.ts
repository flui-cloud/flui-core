import { migrations } from './index';
import { NotificationChoices1790000000107 } from './1790000000107-NotificationChoices';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new NotificationChoices1790000000107()[direction]({
    query: async (q: string) => {
      sql.push(q.replace(/\s+/g, ' ').trim());
    },
  } as never);
  return sql.join('\n');
};

describe('NotificationChoices1790000000107', () => {
  it('is applied', () => {
    expect(migrations).toContain(NotificationChoices1790000000107);
  });

  it('keeps one choice for each application or project, gone with either', async () => {
    const up = await run('up');
    expect(up).toContain('UNIQUE ("userId", "applicationId")');
    expect(up).toContain('UNIQUE ("userId", "projectId")');
    expect(up.match(/ON DELETE CASCADE/g)).toHaveLength(3);
  });

  it('leaves the Inbox and the devices as they were on the way back', async () => {
    const down = await run('down');
    expect(down).toContain('DROP TABLE IF EXISTS "notification_choices"');
    expect(down).not.toMatch(
      /DROP TABLE IF EXISTS "(inbox_items|push_devices)"/,
    );
  });
});
