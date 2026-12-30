import {
  Batch,
  LogLine,
  grouped,
  lineOf,
  page,
  stepFor,
} from './log-line.core';

const source = {
  kind: 'server' as const,
  id: 'n1',
  name: 'n1',
  clusterId: 'c1',
};
const T = 1_798_600_000_000;
const line = (
  secondsAgo: number,
  text: string,
  more: Partial<LogLine> = {},
) => ({
  ...lineOf(
    String(BigInt(T - secondsAgo * 1_000) * 1_000_000n),
    text,
    { level: 'info', service: 'sshd' },
    source,
  ),
  ...more,
});
const batch = (lines: LogLine[], full = false): Batch => ({
  lines,
  full,
  oldest: lines.at(-1)?.ns ?? null,
});

describe('lineOf', () => {
  it('reads a line written as data and leaves out what the collector added', () => {
    const { text, fields, level } = lineOf(
      '1798600000000000000',
      JSON.stringify({
        msg: 'Order saved',
        orderId: 7,
        level: 'error',
        _PID: '1',
        pod: 'web-1',
      }),
      { level: 'error', pod: 'web-1' },
      { ...source, kind: 'application' },
    );
    expect({ text, fields, level }).toEqual({
      text: 'Order saved',
      fields: { orderId: '7' },
      level: 'error',
    });
  });

  it('keeps a plain line as it is', () => {
    expect(line(0, 'plain [x]').text).toBe('plain [x]');
    expect(line(0, '42').text).toBe('42');
  });
});

describe('grouped', () => {
  it('counts the same line once, whatever the port', () => {
    const [group, ...rest] = grouped([
      line(1, 'Invalid user admin from 203.0.113.7 port 51022'),
      line(2, 'Invalid user admin from 203.0.113.7 port 51344'),
      line(3, 'Invalid user admin from 203.0.113.9 port 51344'),
    ]);
    expect(group.times).toBe(2);
    expect(Date.parse(group.at) - Date.parse(group.firstAt)).toBe(1_000);
    expect(rest).toHaveLength(1);
  });

  it('keeps apart two orders of an application', () => {
    const app = { source: { ...source, kind: 'application' as const } };
    expect(
      grouped([
        line(1, 'Order 48787 paid', app),
        line(2, 'Order 48786 paid', app),
      ]),
    ).toHaveLength(2);
  });

  it('keeps apart what a short number tells apart', () => {
    expect(grouped([line(1, 'GET / 200'), line(2, 'GET / 500')])).toHaveLength(
      2,
    );
  });

  it('starts again after ten minutes', () => {
    const ticks = [line(0, 'tick'), line(400, 'tick'), line(700, 'tick')];
    expect(grouped(ticks).map((group) => group.times)).toEqual([2, 1]);
  });
});

describe('page', () => {
  it('stops where an answer was cut short', () => {
    const { lines, before } = page(
      [
        batch([line(1, 'a'), line(5, 'b')], true),
        batch([line(3, 'c'), line(90, 'd')]),
      ],
      10,
    );
    expect(lines.map((l) => l.text)).toEqual(['a', 'c']);
    expect(before).toBe(String(BigInt(line(5, 'b').ns) + 1n));
  });

  it('says there is no more when all was read', () => {
    expect(page([batch([line(1, 'a')])], 10).before).toBeNull();
  });

  it('never splits an instant between two pages, and always goes on', () => {
    const same = [line(2, 'b'), line(2, 'c')];
    const first = page([batch([line(1, 'a'), ...same])], 2);
    expect(first.lines.map((l) => l.text)).toEqual(['a']);
    expect(BigInt(first.before!)).toBeGreaterThan(BigInt(same[0].ns));
    const stuck = page([batch(same, true)], 2);
    expect(stuck.before).toBe(same[0].ns);
  });

  it('goes on past what was all somebody else’s', () => {
    const { lines, before } = page(
      [{ lines: [], full: true, oldest: '99' }],
      5,
    );
    expect(lines).toEqual([]);
    expect(before).toBe('99');
  });
});

it('draws at most sixty buckets', () => {
  const hour = 3_600_000;
  expect([1 / 6, 1, 24, 168].map((h) => stepFor(0, h * hour))).toEqual([
    10, 60, 1_800, 10_800,
  ]);
});
