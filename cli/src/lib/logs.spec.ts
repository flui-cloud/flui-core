jest.mock('chalk', () => {
  const same = (text: string) => text;
  return {
    __esModule: true,
    default: {
      green: same,
      yellow: same,
      red: same,
      blue: same,
      cyan: same,
      dim: same,
      bold: same,
    },
  };
});

import {
  Following,
  LogLineView,
  LogSourceView,
  lineText,
  logsText,
  plain,
  scopeOf,
  serversNamed,
  signInsText,
} from './logs';

const source = (
  kind: LogSourceView['kind'],
  id: string | null,
  name: string,
): LogSourceView => ({
  kind,
  id,
  name,
  clusterId: null,
  errors: 0,
  warnings: 0,
  others: 0,
});
const line = (ns: number, text: string): LogLineView => ({
  ns: String(1_798_600_000_000_000_000n + BigInt(ns)),
  at: '2026-12-30T10:00:00.000Z',
  firstAt: '2026-12-30T10:00:00.000Z',
  times: 1,
  source: source('application', 'a1', 'web'),
  part: null,
  level: 'info',
  text,
});

describe('scopeOf', () => {
  const sources = [
    source('application', 'a1', 'web'),
    source('application', 'a2', 'Web'),
    source('server', 'n1', 'main-worker-1'),
    source('flui', null, 'Flui'),
  ];

  it('finds applications and servers by name, and Flui itself', () => {
    expect(scopeOf(['web', 'main-worker-1', 'flui'], sources)).toEqual({
      applications: 'a1,a2',
      servers: 'n1',
      flui: 'true',
    });
  });

  it('says where to look when there is nothing with that name', () => {
    expect(() => scopeOf(['nope'], sources)).toThrow('flui logs --sources');
  });
});

describe('Following', () => {
  it('prints a line once, and one that arrives late too', () => {
    const following = new Following();
    const [a, late, b] = [line(0, 'a'), line(5, 'late'), line(9, 'b')];
    expect(following.fresh([b, a]).map((l) => l.text)).toEqual(['a', 'b']);
    expect(following.after).toBe(String(BigInt(b.ns) - 5_000_000_000n));
    expect(following.fresh([b, late, a]).map((l) => l.text)).toEqual(['late']);
  });
});

describe('Following page by page', () => {
  const page = (lines: ReturnType<typeof line>[], before: string | null) => ({
    lines,
    before,
    newest: null,
  });

  it('reads the end first, then every page of what came after', async () => {
    const following = new Following();
    const read = jest
      .fn()
      .mockResolvedValueOnce(page([line(0, 'a')], '1'))
      .mockResolvedValueOnce(page([line(9, 'c')], '2'))
      .mockResolvedValueOnce(page([line(8, 'b'), line(0, 'a')], null));
    const texts = async () => {
      const { lines, skipped } = await following.next(read);
      return [lines.map((l) => l.text), skipped];
    };
    expect(await texts()).toEqual([['a'], false]);
    expect(await texts()).toEqual([['b', 'c'], false]);
    expect(read.mock.calls[0][0]).toEqual({});
    expect(read.mock.calls[2][0]).toMatchObject({ before: '2', limit: '1000' });
  });

  it('says when there was too much to print', async () => {
    const following = new Following();
    const read = jest.fn().mockResolvedValue(page([line(0, 'a')], '1'));
    await following.next(read);
    expect((await following.next(read)).skipped).toBe(true);
    expect(read).toHaveBeenCalledTimes(6);
  });
});

it('finds every server with a name, whatever its cluster', () => {
  const sources = [
    source('server', 'n1', 'worker-1'),
    source('server', 'n2', 'worker-1'),
    source('application', 'a1', 'worker-1'),
  ];
  expect(serversNamed('worker-1', sources).map((s) => s.id)).toEqual([
    'n1',
    'n2',
  ]);
  expect(() => serversNamed('nope', sources)).toThrow('Nothing called');
});

it('lets no line drive the terminal', () => {
  expect(plain('\u001b[2J\u001b[31mred\u0007 \u009b1mx')).toBe('red 1mx');
  expect(lineText(line(0, '\u001b]0;title\u0007x'))).not.toContain('\u0007');
});

it('says that there are earlier lines only when there are', () => {
  const view = { lines: [line(0, 'a')], newest: null };
  expect(logsText({ ...view, before: null })).not.toContain('earlier');
  expect(logsText({ ...view, before: '1' })).toContain('earlier');
});

it('puts an address that failed and got in before everything', () => {
  const seen = {
    server: { name: 'main-worker-1' },
    from: '2026-12-30T09:00:00Z',
    to: '2026-12-30T10:00:00Z',
    refused: 3,
    refusedThenIn: true,
    addresses: [{ address: '203.0.113.7', times: 3 }],
    names: [],
    accepted: [],
    daysWithRefusals: 7,
    partial: false,
  };
  expect(signInsText(seen)).toContain('also got in');
  expect(signInsText({ ...seen, refusedThenIn: false })).toContain(
    'Nobody who was refused got in',
  );
});
