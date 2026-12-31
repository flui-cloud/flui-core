import { dataVolumeOf, newerOf, wasAtRest } from './ferretdb-source.util';

const source = (at: string, isSure = true) => ({ at, isSure, label: at });
const [EARLIER, LATER] = ['2026-12-01T03:00:00Z', '2026-12-02T03:00:00Z'];

describe('which of the two brings back the database behind FerretDB', () => {
  it('is the newer, of two that do', () => {
    expect(newerOf(source(LATER), source(EARLIER))).toBe('dump');
    expect(newerOf(source(EARLIER), source(LATER))).toBe('volume');
  });

  it('is the only one there is, also when nobody knows whether it does', () => {
    expect(newerOf(source(EARLIER, false))).toBe('dump');
    expect(newerOf(undefined, source(EARLIER, false))).toBe('volume');
    expect(newerOf()).toBeNull();
  });

  it('is the one known to, whatever its date', () => {
    expect(newerOf(source(EARLIER), source(LATER, false))).toBe('dump');
    expect(newerOf(source(LATER, false), source(EARLIER))).toBe('volume');
    expect(newerOf(source(LATER, false), source(EARLIER, false))).toBe(
      'volume',
    );
  });
});

it('knows a copy nothing wrote to from any other', () => {
  expect(wasAtRest({ quiesce: 'writers-stopped', writersAtStart: 1 })).toBe(
    true,
  );
  expect(wasAtRest({ quiesce: 'none', writersAtStart: 0 })).toBe(true);
  expect(wasAtRest({ quiesce: 'none', writersAtStart: 1 })).toBe(false);
  expect(wasAtRest({ quiesce: 'none' })).toBe(false);
  expect(wasAtRest(null)).toBe(false);
  expect(
    wasAtRest({ quiesce: 'writers-stopped', acknowledgedInconsistent: true }),
  ).toBe(false);
});

it('finds the volume its data is on', () => {
  const volume = (name: string, mountPath: string) => ({ name, mountPath });
  const of = (volumes: object[], kept?: string) =>
    dataVolumeOf({
      volumes,
      env: kept ? [{ name: 'PGDATA', value: kept }] : [],
    } as never)?.name;
  const files = volume('files', '/files');
  const data = volume('data', '/var/lib/postgresql/data');
  expect(of([files, data])).toBe('data');
  expect(of([files, volume('own', '/pg')], '/pg/data')).toBe('own');
  expect(of([files, volume('mysql', '/var/lib/mysql')])).toBe('mysql');
  expect(of([volume('all', '/var/lib/postgresql'), data])).toBe('data');
  expect(of([files])).toBe('files');
  expect(of([files, volume('more', '/more')])).toBeUndefined();
});
