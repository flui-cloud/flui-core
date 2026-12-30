import { CatalogManifest } from '../interfaces/catalog-manifest.interface';
import { restoredManifest } from './restored-manifest.util';

const composed = {
  metadata: { name: 'zitadel' },
  spec: {
    type: 'composed',
    components: [
      {
        name: 'app',
        image: { repository: 'z/app', tag: '1' },
        dependsOn: ['db'],
      },
      {
        name: 'db',
        image: { repository: 'postgres', tag: '17-alpine' },
        when: { option: 'x' },
        dependsOn: ['app'],
        volumes: [{ name: 'data', mountPath: '/d', size: '5Gi' }],
        env: [{ name: 'POSTGRES_USER', value: 'zitadel' }],
      },
    ],
  },
} as unknown as CatalogManifest;

const only = (manifest: CatalogManifest) =>
  (manifest.spec as any).components as any[];

describe('the entry as a restore installs it', () => {
  it('is the entry itself for any other install', () => {
    expect(restoredManifest(composed, null)).toBe(composed);
  });

  it('is only the database, on its own, with what the entry declares', () => {
    const [db, ...others] = only(
      restoredManifest(composed, { job: 'j', component: 'db' }),
    );
    expect(others).toEqual([]);
    expect(db).toMatchObject({
      name: 'db',
      image: { repository: 'postgres', tag: '17-alpine' },
      dependsOn: undefined,
      when: undefined,
    });
    expect(db.env).toEqual([{ name: 'POSTGRES_USER', value: 'zitadel' }]);
  });

  it('takes the tag and the room the backup needs', () => {
    const [db] = only(
      restoredManifest(composed, {
        job: 'j',
        component: 'db',
        imageTag: '16-alpine',
        volumeSize: '20Gi',
      }),
    );
    expect(db.image.tag).toBe('16-alpine');
    expect(db.volumes[0].size).toBe('20Gi');
    expect(only(composed)[1].volumes[0].size).toBe('5Gi');
  });

  it('declares only the restore switches it is given, and as secrets', () => {
    const [db] = only(
      restoredManifest(
        composed,
        { job: 'j', component: 'db' },
        { FLUI_PG_S3_KEY: 'k', POSTGRES_USER: 'other', PATH: '/x' },
      ),
    );
    expect(db.env.slice(1)).toEqual([
      { name: 'FLUI_PG_S3_KEY', value: '', secret: true },
    ]);
  });

  it('says so when the entry has lost that component', () => {
    expect(() =>
      restoredManifest(composed, { job: 'j', component: 'gone' }),
    ).toThrow(/no "gone" any more/);
  });
});
