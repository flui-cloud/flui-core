import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { LokiQueryService } from './loki-query.service';

type Line = [ns: string, text: string];
const RANGE = { startNs: '0', endNs: '1000000', limit: 400 };

/** Answers like Loki: newest first, the end left out, cut at the limit. */
function build(lines: readonly Line[]) {
  const service = new LokiQueryService(
    { get: () => 'http://loki' } as unknown as ConfigService,
    {} as Repository<ClusterEntity>,
  );
  const get = jest.fn((_path: string, { params }: { params: any }) => {
    const values = lines
      .filter(([ns]) => BigInt(ns) < BigInt(params.end))
      .sort(([a], [b]) => Number(BigInt(b) - BigInt(a)))
      .slice(0, params.limit);
    const result = values.length ? [{ stream: { app: 'web' }, values }] : [];
    return Promise.resolve({ data: { data: { result } } });
  });
  Object.assign(service, { httpClient: { get } });
  const read = async (limit = RANGE.limit) =>
    (await service.streams('{app="web"}', { ...RANGE, limit })).flatMap(
      ({ values }) => values,
    );
  const sizes = () => get.mock.calls.map(([, { params }]) => params.limit);
  return { read, sizes };
}

const lines = (n: number, text: string): Line[] =>
  Array.from({ length: n }, (_, i) => [String(i + 1), `${text} ${i}`]);

describe('LokiQueryService.streams', () => {
  it('reads all that was asked for, once each and newest first', async () => {
    const { read } = build(lines(1_000, 'x'));
    const got = await read();
    expect(got.map(([ns]) => Number(ns))).toEqual(
      Array.from({ length: 400 }, (_, i) => 1_000 - i),
    );
  });

  it('asks for fewer lines at a time when they are large', async () => {
    const { read, sizes } = build(lines(1_000, 'x'.repeat(60_000)));
    expect(await read()).toHaveLength(400);
    for (const size of sizes()) expect(size * 60_000).toBeLessThan(4_000_000);
  });

  it('asks once when there is little to read', async () => {
    const { read, sizes } = build(lines(20, 'x'));
    expect(await read()).toHaveLength(20);
    expect(sizes()).toEqual([50]);
  });

  it('loses no line of an instant that two pieces share', async () => {
    const same = lines(300, 'x').map(
      ([, text], i): Line => [i < 120 ? '5' : String(i), text],
    );
    const got = await build(same).read();
    expect(new Set(got.map(([, text]) => text)).size).toBe(300);
    expect(got).toHaveLength(300);
  });

  it('stops at the end of the lines', async () => {
    expect(await build([]).read()).toEqual([]);
    expect(await build(lines(50, 'x')).read()).toHaveLength(50);
  });
});
