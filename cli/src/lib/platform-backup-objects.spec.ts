import {
  completeBackups,
  pickBackup,
  regionFromEndpoint,
} from './platform-backup-objects';

const A = '0b6f1f9e-2f7a-4c53-9a43-8f1d2a0c5e11';
const B = '6c0b8a52-7d1e-4f0a-9b8e-3a2d1c4b5e6f';
const run = (env: string, stamp: string, prefix = '') => [
  `${prefix}platform/${env}/${stamp}/keys/keybundle.age`,
  `${prefix}platform/${env}/${stamp}/db/flui-pg.dump.gz.enc`,
];

describe('platform backup objects', () => {
  it('pairs the files of each run, newest first, and drops a half-written run', () => {
    const found = completeBackups([
      ...run(A, '2026-12-13T05-00-00-000Z'),
      ...run(A, '2026-12-14T05-00-00-000Z', 'flui/'),
      `platform/${A}/2026-12-15T05-00-00-000Z/keys/keybundle.age`,
      'volumes/other/thing',
    ]);
    expect(found.map((r) => r.stamp)).toEqual([
      '2026-12-14T05-00-00-000Z',
      '2026-12-13T05-00-00-000Z',
    ]);
    expect(found[0].dumpKey).toBe(
      `flui/platform/${A}/2026-12-14T05-00-00-000Z/db/flui-pg.dump.gz.enc`,
    );
  });

  it('asks which installation when the bucket holds several', () => {
    const found = completeBackups([
      ...run(A, '2026-12-13T05-00-00-000Z'),
      ...run(B, '2026-12-14T05-00-00-000Z'),
    ]);
    expect(() => pickBackup(found)).toThrow(/--installation/);
    expect(pickBackup(found, { installation: A }).installation).toBe(A);
    expect(
      pickBackup(found, { stamp: '2026-12-14T05-00-00-000Z' }).installation,
    ).toBe(B);
  });

  it('says so when nothing is there', () => {
    expect(() => pickBackup([])).toThrow(/no complete platform backup/);
  });

  it('tells the signing region from the endpoint', () => {
    expect(regionFromEndpoint('https://s3.fr-par.scw.cloud')).toBe('fr-par');
    expect(regionFromEndpoint('fsn1.your-objectstorage.com')).toBe('fsn1');
    expect(
      regionFromEndpoint(
        'https://tenancy.compat.objectstorage.eu-milan-1.oraclecloud.com',
      ),
    ).toBe('eu-milan-1');
    expect(regionFromEndpoint('https://s3.gra.io.cloud.ovh.net')).toBe('gra');
    expect(
      regionFromEndpoint('https://storage.googleapis.com'),
    ).toBeUndefined();
    expect(regionFromEndpoint('https://minio.example.org')).toBeUndefined();
  });
});
