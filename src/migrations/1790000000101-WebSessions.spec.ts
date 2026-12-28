import { migrations } from './index';
import { WebSessions1790000000101 } from './1790000000101-WebSessions';

const run = async (direction: 'up' | 'down') => {
  const sql: string[] = [];
  await new WebSessions1790000000101()[direction]({
    query: async (q: string) => {
      sql.push(q.replace(/\s+/g, ' ').trim());
    },
  } as never);
  return sql;
};

describe('WebSessions1790000000101', () => {
  it('is applied', () => {
    expect(migrations).toContain(WebSessions1790000000101);
  });

  it('keeps no token or cookie in clear, and ends with the account', async () => {
    const up = (await run('up')).join('\n');
    expect(up).toContain('"accessTokenSealed"');
    expect(up).toContain('"refreshTokenSealed"');
    expect(up).toContain('"secretHash"');
    expect(up).not.toMatch(/"(accessToken|refreshToken|secret|state)" /);
    expect(up).toContain('REFERENCES "users"("id") ON DELETE CASCADE');
  });

  it('touches no other table, so going back only signs people out', async () => {
    expect(await run('down')).toEqual([
      'DROP TABLE IF EXISTS "web_sign_ins"',
      'DROP TABLE IF EXISTS "web_sessions"',
    ]);
  });
});
