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
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { CatalogSchemaValidatorService } from '../services/catalog-schema-validator.service';
import { CatalogInstallProcessor } from './catalog-install.processor';

const manifest = new CatalogSchemaValidatorService().validate(
  load(readFileSync(join(__dirname, '../seed/valkey.flui.yaml'), 'utf8')),
);

async function install(stackId: string | null, followInstall: jest.Mock) {
  const steps: string[] = [];
  const row = {
    id: 'install-1',
    slug: 'valkey-ab12',
    clusterId: 'c1',
    stackId,
    envOverrides: {},
    userInputs: {},
    dependencyChoices: [],
  };
  const self = Object.create(CatalogInstallProcessor.prototype);
  Object.assign(self, {
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    operationRepo: {
      update: jest.fn(),
      findOne: async () => ({ status: OperationStatus.COMPLETED }),
    },
    installRepo: {
      updateStatus: async (_id: string, status: string) => steps.push(status),
      update: async (_id: string, data: object) =>
        steps.push(...Object.keys(data)),
      findById: async () => row,
      isWanted: async () => true,
    },
    definitionRepo: {
      findById: async () => ({
        id: 'def-1',
        slug: 'valkey',
        appType: manifest.spec.type,
        version: '8',
        manifest,
      }),
    },
    projects: {
      placementFor: async () => ({ project: { id: 'p1' }, namespace: 'p-x' }),
    },
    sandboxTenants: { exists: async () => false },
    secretGenerator: { generate: () => 'generated' },
    templateResolver: { resolve: (v: string) => v },
    applicationRepo: {
      findByCatalogInstall: async () => [],
      findById: async () => ({ status: ApplicationStatus.RUNNING }),
      update: jest.fn(),
    },
    applicationService: {
      create: async () => ({ id: 'app-1', name: 'valkey', env: [] }),
    },
    blockConnectionUrl: { ensureAtGeneration: jest.fn() },
    deployService: {
      triggerDeployWithImage: async () => {
        steps.push('deploy');
        return { id: 'op' };
      },
    },
    deployConfig: {
      getCatalogInstallWaitTimeoutMs: () => 1000,
      getCatalogInstallPollIntervalMs: () => 1,
      getImageDownloadGraceMs: () => 0,
    },
    poolers: {},
    stacks: {
      followInstall: async (id: string) => {
        steps.push('joined');
        return followInstall(id);
      },
    },
  });
  await self.handleInstall({
    data: { installId: 'install-1', operationId: 'op-1' },
  });
  return steps;
}

describe('an install made for a stack', () => {
  it('puts its applications in the stack as soon as they exist', async () => {
    const follow = jest.fn(async () => undefined);
    expect(await install('stack-1', follow)).toEqual([
      'INSTALLING',
      'applicationIds',
      'joined',
      'deploy',
      'RUNNING',
    ]);
    expect(follow).toHaveBeenCalledWith('install-1');
  });

  it('finishes even when they could not be put there', async () => {
    const follow = jest.fn(async () => {
      throw new Error('name taken');
    });
    expect(await install('stack-1', follow)).toContain('RUNNING');
  });

  it('asks nothing for an install in no stack', async () => {
    expect(await install(null, jest.fn())).not.toContain('joined');
  });
});
