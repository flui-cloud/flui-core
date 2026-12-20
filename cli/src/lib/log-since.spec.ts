import { logsSince } from './log-since';

const NOW = Date.parse('2026-12-20T12:00:00Z');

describe('how far back logs are read', () => {
  it.each([
    ['30m', '2026-12-20T11:30:00.000Z'],
    ['2h', '2026-12-20T10:00:00.000Z'],
    ['7d', '2026-12-13T12:00:00.000Z'],
  ])('counts %s back from now', (value, expected) => {
    expect(logsSince(value, NOW)).toBe(expected);
  });

  it('takes a date as it is', () => {
    expect(logsSince('2026-12-20T09:00:00Z', NOW)).toBe(
      '2026-12-20T09:00:00.000Z',
    );
  });

  it('refuses what is neither, and says what it accepts', () => {
    expect(() => logsSince('yesterday', NOW)).toThrow('30m, 2h or 7d');
  });
});
