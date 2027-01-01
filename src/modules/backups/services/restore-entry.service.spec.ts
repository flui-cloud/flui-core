jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));
jest.mock('jose', () => ({}));

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CatalogManifest,
  CatalogResources,
} from '../../catalog/interfaces/catalog-manifest.interface';
import { CatalogManifestLoaderService } from '../../catalog/services/catalog-manifest-loader.service';
import { CatalogSchemaValidatorService } from '../../catalog/services/catalog-schema-validator.service';
import { restoredManifest } from '../../catalog/utils/restored-manifest.util';
import {
  backupSourceOf,
  databaseIn,
  imageOf,
} from '../utils/restore-entry.util';
import { RestoreEntryService } from './restore-entry.service';

const SEED_DIR = join(__dirname, '..', '..', 'catalog', 'seed');
const loader = new CatalogManifestLoaderService(
  new CatalogSchemaValidatorService(),
);
const load = (): Map<string, CatalogManifest> =>
  new Map(
    readdirSync(SEED_DIR)
      .filter((f) => f.endsWith('.flui.yaml'))
      .map((f) => {
        const { manifest } = loader.load(
          readFileSync(join(SEED_DIR, f), 'utf8'),
        );
        return [manifest.metadata.id, manifest];
      }),
  );

const DUMP = {
  'postgres-dump': {
    engine: 'postgres-dump',
    catalogSlug: 'postgresql',
    restoreEnvPrefix: 'FLUI_DUMP_',
    loadIntoRestored: jest.fn(),
  },
  'mariadb-dump': {
    engine: 'mariadb-dump',
    catalogSlug: 'mariadb',
    restoreEnvPrefix: 'FLUI_DUMP_',
    loadIntoRestored: jest.fn(),
  },
  postgres: {
    engine: 'postgres',
    catalogSlug: 'postgresql',
    restoreEnvPrefix: 'FLUI_PG_',
  },
  mariadb: {
    engine: 'mariadb',
    catalogSlug: 'mariadb',
    restoreEnvPrefix: 'FLUI_MARIADB_',
  },
} as const;

interface Given {
  engine: keyof typeof DUMP;
  version?: string;
  image?: string;
  labels?: Record<string, string>;
  /** Nothing of the source is left but what its backup says. */
  gone?: boolean;
  summary?: Record<string, unknown>;
  size?: string;
}

const from = (slug: string, component?: string) => ({
  'flui.cloud/catalog-app': slug,
  ...(component ? { 'flui.cloud/composed-component': component } : {}),
});

function restore(given: Given, seeds = load()) {
  const definitions = {
    findPublishedBySlug: async (slug: string) =>
      seeds.has(slug) ? { slug, manifest: seeds.get(slug) } : null,
    listPublished: async () =>
      [...seeds].map(([slug, manifest]) => ({ slug, manifest })),
  };
  const app = {
    imageRef: given.image,
    labels: given.labels,
    volumes: given.size ? [{ name: 'data', size: given.size }] : [],
    projectId: null,
  };
  return new RestoreEntryService(definitions as never).entryFor(
    {
      engine: given.engine,
      engineVersion: given.version,
      manifestSummary: given.summary ?? {},
    } as never,
    given.gone ? null : (app as never),
    DUMP[given.engine] as never,
  );
}

const PG = (tag: string) => `ghcr.io/flui-cloud/flui-postgres:${tag}`;
const MARIA = (tag: string) => `docker.io/library/mariadb:${tag}`;

describe('the entry of the catalog a backup goes back into', () => {
  it.each<[string, Given, string, string | undefined, RegExp]>([
    [
      'PostgreSQL 17',
      { engine: 'postgres', version: '17.6', image: PG('17') },
      'postgresql',
      undefined,
      /postgres:17/,
    ],
    [
      'pgvector that says where it came from',
      {
        engine: 'postgres-dump',
        version: '17.6',
        image: 'docker.io/pgvector/pgvector:pg17',
        labels: from('pgvector'),
      },
      'pgvector',
      undefined,
      /flui-postgres:17/,
    ],
    [
      'pgvector known by its image alone',
      {
        engine: 'postgres-dump',
        version: '17.6',
        image: 'pgvector/pgvector:pg17',
      },
      'pgvector',
      undefined,
      /flui-postgres:17/,
    ],
    [
      'pgvector backed up continuously, which starts on the restored files',
      {
        engine: 'postgres',
        version: '17.12',
        image: PG('17-f13311a'),
        labels: from('pgvector'),
      },
      'pgvector',
      undefined,
      /flui-postgres:17/,
    ],
    [
      'the MariaDB 11 of a WordPress',
      {
        engine: 'mariadb-dump',
        version: '11.8.10-MariaDB',
        image: MARIA('11'),
        labels: from('wordpress-composed', 'db'),
      },
      'wordpress-composed',
      'db',
      /mariadb:11/,
    ],
    [
      'a MariaDB 11 a person installed from an image of their own',
      {
        engine: 'mariadb',
        version: '11.8.10-MariaDB',
        image: MARIA('11@sha256:abc'),
      },
      'mariadb',
      undefined,
      /mariadb:11@sha256:abc/,
    ],
    [
      'one written as its short name',
      {
        engine: 'mariadb-dump',
        version: '11.4.2-MariaDB',
        image: 'mariadb:11',
      },
      'mariadb',
      undefined,
      /mariadb:11$/,
    ],
    [
      'a MariaDB 10.11 of an entry that is not in the catalog any more',
      {
        engine: 'mariadb-dump',
        version: '10.11.6-MariaDB',
        image: MARIA('10.11'),
        labels: from('old-shop', 'db'),
      },
      'mariadb',
      undefined,
      /mariadb:10\.11/,
    ],
    [
      'the MariaDB 12.3 of a Nextcloud',
      {
        engine: 'mariadb-dump',
        version: '12.3.4-MariaDB',
        image: MARIA('12.3-noble'),
        labels: from('nextcloud', 'db'),
      },
      'nextcloud',
      'db',
      /mariadb:12\.3/,
    ],
    [
      'the database of Zitadel',
      {
        engine: 'postgres-dump',
        version: '17.6',
        labels: from('zitadel', 'db'),
      },
      'zitadel',
      'db',
      /postgres:17/,
    ],
    [
      'the database of a Metabase that is gone, from what its backup says',
      {
        engine: 'postgres-dump',
        gone: true,
        summary: { source: { catalogApp: 'metabase', component: 'db' } },
      },
      'metabase',
      'db',
      /postgres/,
    ],
  ])('%s', async (_what, given, slug, component, image) => {
    const entry = await restore(given);
    expect(entry.slug).toBe(slug);
    expect(entry.takes.component).toBe(component);
    const manifest = restoredManifest(entry.definition.manifest, {
      job: 'j',
      ...entry.takes,
    });
    expect(imageOf(databaseIn(manifest, component))).toMatch(image);
  });

  it.each(['15', '16'])(
    'keeps PostgreSQL %s in the image it came from',
    async (major) => {
      const image = `${PG(major)}@sha256:${'a'.repeat(64)}`;
      const { slug, takes } = await restore({
        engine: 'postgres',
        version: `${major}.4`,
        image,
        labels: from('postgresql'),
      });
      expect(slug).toBe('postgresql');
      expect(takes.imageTag).toBe(`${major}@sha256:${'a'.repeat(64)}`);
    },
  );

  it('keeps the MariaDB 11 of a WordPress whose entry went on to 12', async () => {
    const seeds = load();
    const db = databaseIn(seeds.get('wordpress-composed'), 'db');
    db.image.tag = '12.3-noble';
    const { takes } = await restore(
      {
        engine: 'mariadb-dump',
        version: '11.8.10-MariaDB',
        image: MARIA('11@sha256:abc'),
        labels: from('wordpress-composed', 'db'),
      },
      seeds,
    );
    expect(takes).toMatchObject({ component: 'db', imageTag: '11@sha256:abc' });
  });

  it.each<[string, Given]>([
    [
      'a dump nobody says the origin of',
      { engine: 'mariadb-dump', version: '11.8.10-MariaDB', gone: true },
    ],
    [
      'the files of one built by someone else',
      {
        engine: 'mariadb',
        version: '10.11.6-MariaDB',
        image: 'registry.example.org/team/mariadb-tuned:7',
      },
    ],
    [
      'an entry that went on, from a backup that does not name its image',
      {
        engine: 'mariadb-dump',
        version: '10.11.6-MariaDB',
        gone: true,
        summary: { source: { catalogApp: 'nextcloud', component: 'db' } },
      },
    ],
  ])(
    'goes into the later MariaDB of the catalog, and says so: %s',
    async (_what, given) => {
      const entry = await restore(given);
      expect(entry.takes.imageTag).toBeUndefined();
      expect(entry.warning).toMatch(/version 1[01].*version 12/);
    },
  );

  it('refuses files of a major version no entry and no image has', async () => {
    await expect(
      restore({ engine: 'postgres', version: '16.4', gone: true }),
    ).rejects.toThrow(/version 16.*Nothing was created\./s);
  });

  describe('of the PostgreSQL behind FerretDB', () => {
    const given: Given = {
      engine: 'postgres-dump',
      image: 'ghcr.io/flui-cloud/postgres-documentdb:17',
      labels: from('ferretdb', 'db'),
    };

    it('refuses a dump without the names of its collections, and says what to do', async () => {
      for (const summary of [
        undefined,
        { contents: { database: 'postgres', tables: 31 } },
      ]) {
        await expect(restore({ ...given, summary })).rejects.toThrow(
          /FerretDB does not hold the names of its collections.*A new backup can be.*This one is kept.*Nothing was created\./s,
        );
      }
    });

    it.each<[string, Record<string, unknown>]>([
      ['written so', { format: 'documents' }],
      ['nobody knows of', { source: { image: given.image } }],
      ['of a later way of writing', { format: 'documents-2' }],
    ])('takes one %s when the log of its job was lost', async (_w, summary) => {
      expect((await restore({ ...given, summary })).slug).toBe('ferretdb');
    });

    it.each<[string, Record<string, string> | undefined]>([
      ['nothing of the catalog', undefined],
      ['another entry', from('postgresql')],
      ['one that is gone', from('own-ferretdb', 'db')],
    ])('goes into the FerretDB of the catalog from %s', async (_w, labels) => {
      const summary = { format: 'documents' };
      const { slug, takes } = await restore({ ...given, labels, summary });
      expect([slug, takes.component]).toEqual(['ferretdb', 'db']);
    });

    it('goes into no plain PostgreSQL when the catalog has no FerretDB', async () => {
      const seeds = new Map(load());
      seeds.delete('ferretdb');
      await expect(
        restore({ ...given, summary: { format: 'documents' } }, seeds),
      ).rejects.toThrow(
        /no FerretDB to restore this backup into\. Nothing was/,
      );
    });

    it('takes one that has them, and says that no FerretDB comes with it', async () => {
      const { slug, takes, warning } = await restore({
        ...given,
        summary: {
          contents: { database: 'postgres', tables: 0, documents: 0 },
        },
      });
      expect([slug, takes.component]).toEqual(['ferretdb', 'db']);
      expect(warning).toMatch(/without a FerretDB in front of it/);
    });

    it('comes back in the image it was in, whatever the entry went on to', async () => {
      const summary = {
        contents: { database: 'postgres', tables: 0, documents: 0 },
      };
      const before = '17-0.106.0-ferretdb-2.5.0@sha256:abc';
      const image = `ghcr.io/flui-cloud/postgres-documentdb:${before}`;
      expect((await restore({ ...given, summary, image })).takes.imageTag).toBe(
        before,
      );
      const { repository, tag } = databaseIn(
        load().get('ferretdb'),
        'db',
      ).image;
      expect(
        (
          await restore({
            ...given,
            summary,
            image: `ghcr.io/${repository}:${tag}`,
          })
        ).takes.imageTag,
      ).toBeUndefined();
    });
  });

  it('gives it the room the source had, or more when the data needs it', async () => {
    const given: Given = {
      engine: 'postgres-dump',
      image: PG('17'),
      labels: from('postgresql'),
    };
    expect((await restore({ ...given, size: '40Gi' })).takes.volumeSize).toBe(
      '40Gi',
    );
    expect(
      (await restore({ ...given, size: '1Gi' })).takes.volumeSize,
    ).toBeUndefined();
    expect(
      (
        await restore({
          ...given,
          summary: {
            contents: { database: 'd', tables: 1, bytes: 50 * 1024 ** 3 },
          },
        })
      ).takes.volumeSize,
    ).toBe('61Gi');
  });

  it('signs in with the names of the source inside an application, and where its backup has them', async () => {
    const zitadel = await restore({
      engine: 'postgres-dump',
      labels: from('zitadel', 'db'),
    });
    expect(zitadel.sameNames).toBe(true);
    const old = await restore({ engine: 'postgres-dump', image: PG('17') });
    expect(old.sameNames).toBe(false);
  });

  it('is told the names an application gives its database after its own install', async () => {
    const lab = {
      engine: 'postgres-dump',
      labels: from('flui-lab', 'postgres'),
    } as const;
    const known = await restore({
      ...lab,
      summary: { identities: { user: 'flui-lab-0d00b1', database: 'x' } },
    });
    expect(known).toMatchObject({
      sameNames: true,
      namedByInstall: ['POSTGRES_DB', 'POSTGRES_USER'],
    });
    const zitadel = await restore({
      engine: 'postgres-dump',
      labels: from('zitadel', 'db'),
    });
    expect(zitadel.namedByInstall).toEqual([]);
  });
});

describe('an entry as a restore installs it', () => {
  const databases = [...load()].flatMap(([slug, manifest]) =>
    manifest.spec.type === 'composed'
      ? manifest.spec.components
          .filter((c) => ['postgres', 'mariadb'].includes(c.engine))
          .map((c) => [`${slug}/${c.name}`, manifest, c.name] as const)
      : [],
  );

  it('finds the databases of the composed applications', () => {
    expect(databases.length).toBeGreaterThan(10);
  });

  it.each(databases)(
    '%s stands alone, asking nothing of the rest of its application',
    (_key, manifest, component) => {
      const alone = restoredManifest(
        manifest,
        { job: 'j', component },
        { FLUI_MARIADB_RESTORE: '1', FLUI_MARIADB_S3_KEY: 'k', OTHER: 'x' },
      );
      const spec = alone.spec as unknown as {
        components: Array<{ dependsOn?: unknown; env: { name: string }[] }>;
      };
      expect(spec.components).toHaveLength(1);
      expect(spec.components[0].dependsOn).toBeUndefined();
      expect(JSON.stringify(alone.spec)).not.toContain('{{components.');
      expect(JSON.stringify(alone.spec)).not.toContain('{{options.');
      const names = spec.components[0].env.map((e) => e.name);
      expect(names).toEqual(
        expect.arrayContaining(['FLUI_MARIADB_RESTORE', 'FLUI_MARIADB_S3_KEY']),
      );
      expect(names).not.toContain('OTHER');
      expect(alone.spec).not.toHaveProperty('domain');
      expect(alone.spec).not.toHaveProperty('postInstall');
    },
  );

  it('is the entry itself for every other install', () => {
    const manifest = load().get('nextcloud');
    expect(restoredManifest(manifest, null, { FLUI_MARIADB_S3_KEY: 'k' })).toBe(
      manifest,
    );
  });

  it('runs with the memory its source ran with, also once the source is gone', async () => {
    const resources = {
      cpu: { request: '100m' },
      memory: { request: '128Mi', limit: '512Mi' },
    };
    const source = backupSourceOf({
      labels: from('postgresql'),
      imageRef: PG('17'),
      volumes: [],
      projectId: null,
      resources: { ...resources, ephemeralStorage: { limit: '2Gi' } },
    } as never);
    expect(source.resources).toEqual(resources);

    const entry = await restore({
      engine: 'postgres',
      version: '17.6',
      gone: true,
      summary: { source },
    });
    const own = entry.definition.manifest;
    const made = databaseIn(
      restoredManifest(own, { job: 'j', ...entry.takes }),
    ) as unknown as { resources: CatalogResources };
    const { resources: before } = databaseIn(own) as unknown as {
      resources: CatalogResources;
    };
    expect(made.resources).toEqual({
      requests: { ...before.requests, cpu: '100m', memory: '128Mi' },
      limits: { ...before.limits, memory: '512Mi' },
    });
  });

  it('runs with what the entry says when the backup does not remember', async () => {
    const entry = await restore({
      engine: 'postgres',
      version: '17.6',
      image: PG('17'),
      labels: from('postgresql'),
    });
    expect(entry.takes).not.toHaveProperty('resources');
  });
});
