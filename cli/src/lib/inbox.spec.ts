jest.mock('chalk', () => {
  const same = (text: string) => text;
  return {
    __esModule: true,
    default: { green: same, yellow: same, red: same },
  };
});
jest.mock('@oclif/core', () => ({ Errors: { CLIError: Error } }));

import { inboxSummary, inboxTable } from './inbox';

describe('the Inbox in a terminal', () => {
  it('names what needs somebody in plain words', () => {
    const table = inboxTable([
      {
        id: 'i-1',
        kind: 'request',
        state: 'waiting',
        title: 'Restart shop',
        read: false,
        archived: false,
        changedAt: '2026-12-27T10:00:00Z',
      },
    ]);
    expect(table).toContain('2026-12-27 10:00');
    expect(table).toContain('new');
    expect(table).toContain('needs your answer');
  });

  it('counts what waits apart from what is only unread', () => {
    expect(inboxSummary({ unread: 2, waiting: 0, items: [] })).toBe(
      '2 unread.',
    );
    expect(inboxSummary({ unread: 0, waiting: 1, items: [] })).toBe(
      '0 unread, 1 needs your answer.',
    );
  });
});
