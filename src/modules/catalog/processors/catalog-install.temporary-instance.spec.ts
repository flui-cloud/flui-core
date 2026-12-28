// Same reason as the sibling specs: the processor's import graph reaches
// ESM-only packages ts-jest cannot transform.
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { readFileSync } from 'fs';
import { join } from 'path';
import { load } from 'js-yaml';
import { CatalogSchemaValidatorService } from '../services/catalog-schema-validator.service';
import { CatalogInstallProcessor } from './catalog-install.processor';

const manifestOf = (file: string) =>
  new CatalogSchemaValidatorService().validate(
    load(readFileSync(join(__dirname, '..', 'seed', file), 'utf8')),
  );

const INSTANCE = { id: 'i1', code: 'k3x9q2' };

/** Runs an install up to the deploy of its last application, which stops it. */
async function applicationsOf(
  file: string,
  install: object,
): Promise<{
  created: Array<{ slug: string; place: unknown }>;
  asked: unknown[];
}> {
  const manifest = manifestOf(file);
  const parts = (manifest.spec as { components?: unknown[] }).components;
  const created: Array<{ slug: string; place: unknown }> = [];
  const asked: unknown[] = [];
  const row = {
    id: 'install-1',
    clusterId: 'c1',
    projectId: 'p1',
    userId: 'u1',
    options: {},
    envOverrides: {},
    userInputs: {},
    dependencyChoices: [],
    skipEndpoint: true,
    ...install,
  };
  const self = Object.create(CatalogInstallProcessor.prototype);
  Object.assign(self, {
    logger: { log() {}, warn() {}, error() {} },
    operationRepo: { update: async () => {} },
    installRepo: {
      updateStatus: async () => true,
      isWanted: async () => true,
      update: async () => {},
      findById: async () => row,
    },
    definitionRepo: {
      findById: async () => ({
        id: 'def-1',
        slug: manifest.metadata.id,
        appType: manifest.spec.type,
        version: '1',
        manifest,
      }),
    },
    projects: {
      placementFor: async (input: { stackInstanceId?: string }) => {
        asked.push(input);
        return input.stackInstanceId
          ? {
              project: { id: 'p1' },
              namespace: 'i-shop-k3x9q2',
              instance: INSTANCE,
            }
          : { project: { id: 'p1' }, namespace: 'p-shop' };
      },
    },
    clusterRepository: { findOne: async () => null },
    clusterDnsZoneService: { getZoneAssignment: async () => null },
    sandboxTenants: { exists: async () => false },
    secretGenerator: { generate: () => 'generated' },
    templateResolver: { resolve: (v: string) => v },
    applicationRepo: {
      findByCatalogInstall: async () => [],
      update: async () => {},
    },
    applicationService: {
      create: async (
        _cluster: string,
        dto: { slug: string },
        _user: string,
        place?: unknown,
      ) => {
        created.push({ slug: dto.slug, place });
        return { id: `app-${created.length}`, slug: dto.slug, env: [] };
      },
    },
    blockConnectionUrl: { ensureAtGeneration: async () => {} },
    poolers: { newSpec: () => ({}) },
    waitForDeployOperation: async () => ({ ok: true }),
    deployConfig: {
      getCatalogInstallWaitTimeoutMs: () => 10,
      getCatalogInstallPollIntervalMs: () => 1,
    },
    deployService: {
      triggerDeployWithImage: async () => {
        if (created.length === (parts?.length ?? 1)) throw new Error('enough');
        return { id: 'op' };
      },
    },
  });
  await self
    .handleInstall({ data: { installId: 'install-1', operationId: 'op-1' } })
    .catch((error: Error) => expect(error.message).toContain('enough'));
  return { created, asked };
}

const PLACE = { stackInstanceId: 'i1', componentName: 'wiki' };

describe('an install made for a temporary instance', () => {
  it('gives its application the name and the place of the component', async () => {
    const { created, asked } = await applicationsOf('postgresql.flui.yaml', {
      slug: 'wiki-k3x9q2',
      ...PLACE,
    });
    expect(created).toEqual([{ slug: 'wiki-k3x9q2', place: PLACE }]);
    expect(asked[0]).toEqual({
      projectId: 'p1',
      userId: 'u1',
      stackInstanceId: 'i1',
      clusterId: 'c1',
    });
  });

  it('puts every part of a composed one in the instance, each under its own name', async () => {
    const { created } = await applicationsOf('umami.flui.yaml', {
      slug: 'wiki-k3x9q2',
      ...PLACE,
    });
    expect(created.length).toBeGreaterThan(1);
    for (const { slug, place } of created) {
      const { componentName, stackInstanceId } = place as typeof PLACE;
      expect(stackInstanceId).toBe('i1');
      expect(componentName).toMatch(/^wiki-./);
      expect(slug).toBe(`${componentName}-k3x9q2`);
    }
    expect(new Set(created.map((c) => c.slug)).size).toBe(created.length);
  });
});

describe('an install outside every temporary instance', () => {
  it('is placed and named as before', async () => {
    const { created, asked } = await applicationsOf('umami.flui.yaml', {
      slug: 'umami-ab12',
    });
    expect(asked[0]).toEqual({ projectId: 'p1', userId: 'u1' });
    for (const { slug, place } of created) {
      expect(slug).toMatch(/^umami-ab12-/);
      expect(place).toBeUndefined();
    }
  });
});
