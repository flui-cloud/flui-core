jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { NotFoundException } from '@nestjs/common';
import {
  APP_ACTION_KEY,
  AppAccessGuard,
} from '../applications/guards/app-access.guard';
import { DataCapabilitiesController } from './data-capabilities.controller';
import {
  describeApp,
  describeSet,
  DescribedApp,
  versionOfImage,
} from './data-capabilities.core';
import { DataCapabilitiesService } from './data-capabilities.service';
import { DATASTORES } from './datastore-descriptors';
import { DataMode, DataReach, LiveProof } from './data-capabilities.types';

const volume = [{ name: 'data', mountPath: '/data' }];

const app = (over: Partial<DescribedApp>): DescribedApp => ({
  id: 'app-1',
  name: 'App',
  labels: {},
  volumes: volume,
  ...over,
});

const postgres = app({
  id: 'pg',
  imageRef: 'ghcr.io/flui-cloud/flui-postgres:17-dev@sha256:abc',
  labels: { 'flui.cloud/db-engine': 'postgres' },
});

const at = (
  described: ReturnType<typeof describeApp>,
  mode: DataMode,
  reach: DataReach = 'same_cluster',
) => described.capabilities.find((c) => c.mode === mode && c.reach === reach)!;

const proof: LiveProof = {
  descriptor: 'postgres',
  version: '17',
  mode: 'pitr',
  reach: 'same_cluster',
  testedAt: '2026-01-01',
  release: '0.0.0-test',
  note: 'rows and indexes checked',
};

describe('the state of a mode', () => {
  it('is unverified while the code is complete and nothing proves it', () => {
    const described = describeApp(postgres, []);
    expect(at(described, 'pitr')).toMatchObject({
      state: 'unverified',
      proof: null,
    });
    expect(described.capabilities.map((c) => c.state)).not.toContain(
      'supported',
    );
  });

  it('is supported only for the mode, reach and version that were proven', () => {
    const described = describeApp(postgres, [proof]);
    expect(at(described, 'pitr').state).toBe('supported');
    expect(at(described, 'pitr').proof?.testedAt).toBe('2026-01-01');
    expect(at(described, 'pitr', 'other_cluster').state).toBe('unverified');
    expect(at(described, 'restore').state).toBe('unverified');
    expect(
      at(describeApp(postgres, [{ ...proof, version: '18' }]), 'pitr').state,
    ).toBe('unverified');
  });

  it('is not lifted by a proof when steps are missing', () => {
    const described = describeApp(postgres, [
      { ...proof, mode: 'live_clone', reach: 'other_cluster' },
    ]);
    expect(at(described, 'live_clone', 'other_cluster')).toMatchObject({
      state: 'partial',
      proof: null,
    });
  });
});

describe('recognising what an application stores', () => {
  it.each([
    ['docker.io/library/postgres:17-alpine@sha256:9', '17'],
    ['pgvector/pgvector:pg17', '17'],
    ['library/mariadb:12.3-noble', '12.3'],
    ['registry:5000/team/app', null],
    ['library/redis:latest', null],
    ['library/postgres:alpine3.20', null],
    ['ghcr.io/acme/db:3fa9c1e', null],
    [undefined, null],
  ])('%s is version %s', (image, version) => {
    expect(versionOfImage(image)).toBe(version);
  });

  it('names a database someone brought themselves from its image', () => {
    expect(
      describeApp(app({ imageRef: 'docker.io/library/postgres:16' })).datastore,
    ).toBe('postgres-vendor');
  });

  it('reports the highly available database, not the instance left behind', () => {
    const described = describeApp({
      ...postgres,
      databaseHa: { state: 'active' } as never,
    });
    expect(described.datastore).toBe('postgres-ha');
    expect(at(described, 'volume_copy').state).toBe('unsupported');
  });

  it('restores another version into that version', () => {
    const described = describeApp({
      ...postgres,
      imageRef: 'ghcr.io/flui-cloud/flui-postgres:16',
    });
    expect(described.datastore).toBe('postgres-other-version');
    expect(at(described, 'restore').state).toBe('supported');
  });

  it('says it does not know what a volume holds, rather than calling it files', () => {
    for (const imageRef of [
      'library/mongo:8',
      'timescale/timescaledb:2.17.2-pg17',
      'x/y:1',
    ]) {
      const described = describeApp(app({ imageRef }), []);
      expect(described.datastore).toBe('unrecognised');
      expect(at(described, 'live_clone')).toMatchObject({
        state: 'partial',
        limit: 'flui',
        reason: expect.stringMatching(
          /does not know what.*only with the app stopped/,
        ),
      });
      expect(at(described, 'volume_copy')).toMatchObject({
        state: 'partial',
        requirements: expect.arrayContaining([
          expect.stringMatching(/copies them while they change/),
        ]),
      });
    }
  });

  it('calls files only what the catalog says is files', () => {
    const described = describeApp(
      app({
        imageRef: 'ollama/ollama:0.40',
        labels: { 'flui.cloud/catalog-app': 'ollama' },
      }),
    );
    expect(described.datastore).toBe('files');
  });

  it('calls an application without a volume nothing', () => {
    expect(describeApp(app({ imageRef: 'x/y:1', volumes: [] }))).toMatchObject({
      datastore: null,
      holdsData: false,
      capabilities: [],
    });
  });

  it('calls a cache without a volume memory only', () => {
    expect(
      describeApp(app({ imageRef: 'library/redis:8', volumes: [] })),
    ).toMatchObject({ datastore: 'memory-only', holdsData: false });
  });
});

describe('what depends on the label Flui stamps', () => {
  it.each(['library/redis:8', 'valkey/valkey:9'])(
    'does not say %s saves its data before a copy when nobody declared it',
    (imageRef) => {
      const own = at(describeApp(app({ imageRef })), 'volume_copy');
      expect(own.sourceImpact).toMatch(/is stopped/);
      const declared = at(
        describeApp(
          app({
            imageRef,
            labels: {
              'flui.cloud/db-engine': imageRef.startsWith('v')
                ? 'valkey'
                : 'redis',
            },
          }),
        ),
        'volume_copy',
      );
      expect(declared.sourceImpact).toMatch(/saves its data to disk first/);
    },
  );

  it('offers no dump of a MariaDB or MySQL someone brought', () => {
    for (const imageRef of ['library/mysql:8.4', 'library/mariadb:12.3']) {
      const described = describeApp(app({ imageRef }), []);
      expect(JSON.stringify(described)).not.toMatch(/scheduled dump/);
      expect(at(described, 'pitr').limit).toBe('flui');
    }
  });
});

describe('a version Flui does not know', () => {
  const versioned = (imageRef: string, over: Partial<DescribedApp> = {}) =>
    describeApp({ ...postgres, imageRef, ...over }, []);

  it.each([
    ['library/postgres:18', /version 18/],
    ['ghcr.io/flui-cloud/flui-postgres:18-dev', /version 18/],
    ['library/postgres:latest', /cannot tell which version/],
  ])('%s is answered with care, and with a notice', (imageRef, notice) => {
    const described = versioned(imageRef);
    expect(described.notice).toMatch(notice);
    for (const mode of ['restore', 'pitr', 'live_clone'] as const) {
      expect(at(described, mode)).toMatchObject({
        state: 'unsupported',
        limit: 'version',
      });
    }
    expect(at(described, 'volume_copy').state).toBe('partial');
  });

  it('counts for a highly available database too', () => {
    const databaseHa = { state: 'active' } as never;
    const other = versioned('library/postgres:16', { databaseHa });
    expect(other.notice).toMatch(/version 16/);
    expect(at(other, 'pitr').state).toBe('unsupported');
    expect(versioned(postgres.imageRef!, { databaseHa }).notice).toBeNull();
  });

  it('reads the version of the server, not of the extension', () => {
    expect(versionOfImage('pgvector/pgvector:0.8.0-pg17')).toBe('17');
    expect(versionOfImage('library/postgres:17-alpine3.20')).toBe('17');
  });

  it('asks for the unseal key wherever the data of OpenBao is copied', () => {
    const { restore, volume_copy } = DATASTORES.openbao.modes;
    for (const spec of [restore.same_cluster, volume_copy.other_cluster]) {
      expect(spec.requirements).toContainEqual(
        expect.stringMatching(/unseal key/),
      );
    }
  });

  it('is only a notice where the copy goes into the same image', () => {
    const redis = describeApp(
      app({
        imageRef: 'library/redis:7',
        labels: { 'flui.cloud/db-engine': 'redis' },
      }),
      [],
    );
    expect(redis.notice).toMatch(/version 7/);
    expect(at(redis, 'restore').state).toBe('partial');
  });

  it('says nothing about a version it knows, or data that has none', () => {
    expect(versioned('library/postgres:16').notice).toBeNull();
    expect(describeApp(app({ imageRef: 'x/y:1' })).notice).toBeNull();
  });
});

describe('what a copy asks of the person', () => {
  it('says the app stops only when asked to', () => {
    const copy = at(describeApp(postgres), 'volume_copy');
    expect(copy.sourceImpact).toMatch(/^If you ask for it/);
    expect(copy.requirements.join(' ')).toMatch(
      /Ask for the app to be stopped/,
    );
  });

  it('says a pgvector database may be copied to another cluster without the extension', () => {
    const described = describeApp({
      ...postgres,
      imageRef: 'pgvector/pgvector:pg17',
    });
    expect(at(described, 'live_clone', 'other_cluster').reason).toMatch(
      /vector extension/,
    );
  });
});

describe('a set of components', () => {
  const files = app({ id: 'web', imageRef: 'x/y:1' });
  const web = app({ id: 'api', imageRef: 'x/z:1', volumes: [] });

  it('is as able as its weakest component, and names it', () => {
    const { together, components } = describeSet([postgres, files, web], []);
    expect(components).toHaveLength(3);
    expect(
      together.find((c) => c.mode === 'pitr' && c.reach === 'same_cluster'),
    ).toEqual({
      mode: 'pitr',
      reach: 'same_cluster',
      state: 'unsupported',
      heldBackBy: ['web'],
    });
    expect(
      together.find((c) => c.mode === 'empty' && c.reach === 'same_cluster'),
    ).toMatchObject({ state: 'unverified', heldBackBy: ['pg', 'web'] });
  });

  it('has nothing to say when no component holds data', () => {
    expect(describeSet([web]).together).toEqual([]);
  });
});

describe('GET /applications/:id/data-capabilities', () => {
  it('is behind the per-application guard, as a read', () => {
    expect(
      Reflect.getMetadata('__guards__', DataCapabilitiesController),
    ).toContain(AppAccessGuard);
    expect(Reflect.getMetadata('path', DataCapabilitiesController)).toBe(
      'applications/:id/data-capabilities',
    );
    expect(
      Reflect.getMetadata(
        APP_ACTION_KEY,
        DataCapabilitiesController.prototype.get,
      ),
    ).toBe('app:read');
  });

  it('answers 404 for an application that does not exist', async () => {
    const service = new DataCapabilitiesService({
      findByIdLite: async () => null,
    } as never);
    await expect(service.forApplication('gone')).rejects.toThrow(
      NotFoundException,
    );
  });
});
