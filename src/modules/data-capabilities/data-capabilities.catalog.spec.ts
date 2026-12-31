jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));
jest.mock('jose', () => ({}));

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hookForEngine } from '../applications/services/volume-copy-hooks';
import {
  CatalogComponent,
  CatalogManifest,
  CatalogSpecBuildingBlock,
} from '../catalog/interfaces/catalog-manifest.interface';
import { CatalogManifestLoaderService } from '../catalog/services/catalog-manifest-loader.service';
import { CatalogSchemaValidatorService } from '../catalog/services/catalog-schema-validator.service';
import { COMPONENT_DATA_FACTS } from './component-facts';
import {
  coversVersion,
  datastoreOf,
  DescribedApp,
  proofFor,
  versionOfImage,
} from './data-capabilities.core';
import {
  DATA_MODES,
  DATA_REACHES,
  DataStoreDescriptor,
} from './data-capabilities.types';
import {
  ALL_DATASTORES,
  DATASTORES,
  RESTORES_INTO,
} from './datastore-descriptors';
import { LIVE_PROOFS } from './live-proofs';

const SEED_DIR = join(__dirname, '..', 'catalog', 'seed');
const loader = new CatalogManifestLoaderService(
  new CatalogSchemaValidatorService(),
);

interface SeedComponent {
  key: string;
  engine?: string;
  /** The names of the variables it is given. */
  variables: string[];
  app: DescribedApp;
}

/** Each component as the installer records it. */
function componentsOf(manifest: CatalogManifest): SeedComponent[] {
  const slug = manifest.metadata.id;
  const spec = manifest.spec as { components?: CatalogComponent[] };
  const single = manifest.spec as unknown as CatalogSpecBuildingBlock;
  const parts = spec.components ?? [{ ...single, name: '' }];
  return parts.map((part) => {
    const c = part as CatalogComponent;
    const key = c.name ? `${slug}/${c.name}` : slug;
    return {
      key,
      engine: c.engine,
      variables: (c.env ?? []).map((v) => v.name),
      app: {
        id: key,
        name: key,
        imageRef: `${c.image.repository}:${c.image.tag}`,
        volumes: (c.volumes ?? []) as never,
        configFiles: c.configFiles,
        labels: {
          'flui.cloud/catalog-app': slug,
          ...(c.name && { 'flui.cloud/composed-component': c.name }),
          ...(c.engine && { 'flui.cloud/db-engine': c.engine }),
        },
      },
    };
  });
}

const SEEDS = readdirSync(SEED_DIR)
  .filter((f) => f.endsWith('.flui.yaml'))
  .flatMap((f) =>
    componentsOf(loader.load(readFileSync(join(SEED_DIR, f), 'utf8')).manifest),
  );
const storing = SEEDS.filter(
  (c) =>
    c.engine ||
    (c.app.volumes?.length ?? 0) > 0 ||
    COMPONENT_DATA_FACTS[c.key]?.store,
);

const seed = (key: string) => SEEDS.find((c) => c.key === key)!;

describe('every catalog component that stores data is described', () => {
  it('reads the whole catalog', () => {
    expect(storing.length).toBeGreaterThan(40);
  });

  it.each(storing.map((c) => [c.key, c] as const))('%s', (_key, c) => {
    const descriptor = datastoreOf(c.app);
    expect(descriptor).not.toBeNull();
    if (descriptor === DATASTORES.memoryOnly) return;
    if (descriptor!.versions.length === 0) {
      expect(['sqlite', 'files']).toContain(descriptor!.key);
      return;
    }
    const version = versionOfImage(c.app.imageRef);
    expect({
      version,
      described: descriptor!.versions.some((v) => coversVersion(v, version)),
    }).toEqual({ version, described: true });
  });

  it('says what each volume holds when no engine is declared', () => {
    const unsaid = storing
      .filter((c) => !c.engine && !COMPONENT_DATA_FACTS[c.key]?.store)
      .map((c) => c.key);
    expect(unsaid).toEqual([]);
  });

  it('keeps no fact about a component the catalog no longer has', () => {
    const known = new Set(SEEDS.map((c) => c.key));
    expect(
      Object.keys(COMPONENT_DATA_FACTS).filter((k) => !known.has(k)),
    ).toEqual([]);
  });

  it('names only variables its components have', () => {
    const unknown = Object.entries(COMPONENT_DATA_FACTS).flatMap(
      ([key, { dataKeys = [], ownDatabase }]) =>
        [...dataKeys, ...(ownDatabase ? [ownDatabase.passwordIn] : [])]
          .filter((name) => !seed(key).variables.includes(name))
          .map((name) => `${key} ${name}`),
    );
    expect(unknown).toEqual([]);
  });

  it('resolves the databases to the descriptor of how they were installed', () => {
    const keyOf = (key: string) => datastoreOf(seed(key).app)?.key;
    expect({
      postgresql: keyOf('postgresql'),
      pgvector: keyOf('pgvector'),
      ferretdb: keyOf('ferretdb/db'),
      umami: keyOf('umami/db'),
      zitadel: keyOf('zitadel/db'),
      mariadb: keyOf('mariadb'),
      wordpress: keyOf('wordpress-composed/db'),
      nextcloud: keyOf('nextcloud/db'),
      cache: keyOf('nextcloud/redis'),
    }).toEqual({
      postgresql: 'postgres',
      pgvector: 'postgres',
      ferretdb: 'postgres-documentdb',
      umami: 'postgres-vendor',
      zitadel: 'postgres-vendor',
      mariadb: 'mariadb-vendor',
      wordpress: 'mariadb-vendor',
      nextcloud: 'mariadb-vendor',
      cache: 'memory-only',
    });
  });
});

describe('the descriptors agree with the backup engines', () => {
  it('name the versions the catalog really installs', () => {
    expect(
      coversVersion(
        RESTORES_INTO.postgres,
        versionOfImage(seed('postgresql').app.imageRef),
      ),
    ).toBe(true);
    expect(
      coversVersion(
        RESTORES_INTO.mariadb,
        versionOfImage(seed('mariadb').app.imageRef),
      ),
    ).toBe(true);
  });

  it('say a database keeps running during a volume copy only when Flui can ask it to save first', () => {
    for (const engine of ['redis', 'valkey'] as const) {
      expect(hookForEngine(engine)).toBeDefined();
      expect(
        DATASTORES[engine].modes.volume_copy.same_cluster.sourceImpact,
      ).toMatch(/keeps running/);
    }
    for (const engine of ['postgres', 'mariadb', 'garage', 'nats'] as const) {
      expect(hookForEngine(engine)).toBeUndefined();
      expect(
        DATASTORES[engine].modes.volume_copy.same_cluster.sourceImpact,
      ).toMatch(/is stopped/);
    }
  });
});

describe('the descriptors are complete', () => {
  it('have one key each', () => {
    const keys = ALL_DATASTORES.map((d) => d.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it.each(ALL_DATASTORES.map((d) => [d.key, d] as const))(
    '%s says how, or whose limit it is and why',
    (_key, d) => {
      for (const mode of DATA_MODES) {
        for (const reach of DATA_REACHES) {
          const spec = d.modes[mode][reach];
          const at = { mode, reach };
          if (spec.implementation === 'complete') {
            expect({ ...at, limit: spec.limit }).toEqual({
              ...at,
              limit: null,
            });
            expect(spec.method).toBeTruthy();
          } else {
            expect({ ...at, limited: !!spec.limit }).toEqual({
              ...at,
              limited: true,
            });
            expect(spec.reason).toBeTruthy();
          }
          expect(
            `${spec.method} ${spec.reason} ${spec.sourceImpact} ${spec.requirements.join(' ')}`,
          ).not.toMatch(/namespace|kubernetes|\bpvc\b|\bpod\b/i);
        }
      }
    },
  );
});

describe('live proofs', () => {
  it('each name a described version of a mode whose code is complete', () => {
    for (const proof of LIVE_PROOFS) {
      const descriptor = ALL_DATASTORES.find((d) => d.key === proof.descriptor);
      expect(descriptor).toBeDefined();
      expect(
        descriptor!.versions.length === 0 ||
          descriptor!.versions.some((v) => coversVersion(v, proof.version)),
      ).toBe(true);
      expect(descriptor!.modes[proof.mode][proof.reach].implementation).toBe(
        'complete',
      );
      expect(proof.testedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(proof.release).toBeTruthy();
      expect(proof.note).toBeTruthy();
    }
  });

  // Without one, a copy of a stack starts with an empty broker.
  it.each([
    ['kafka', 'definitions'],
    ['nats', 'definitions'],
    ['rabbitmq', 'definitions'],
    ['debezium', 'definitions'],
    ['openbao', 'seeded'],
  ] as const)('cover the version of %s in the catalog', (key, mode) => {
    const { app } = seed(key);
    const version = versionOfImage(app.imageRef);
    const proof = proofFor(
      LIVE_PROOFS,
      datastoreOf(app)!,
      version,
      mode,
      'same_cluster',
    );
    expect({ version, proven: !!proof }).toEqual({ version, proven: true });
  });
});
