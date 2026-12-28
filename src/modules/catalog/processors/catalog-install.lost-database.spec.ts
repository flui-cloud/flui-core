jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('libsodium-wrappers', () => ({}));

import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import { CatalogInstallProcessor } from './catalog-install.processor';

const DOWN = 'connect ECONNREFUSED 10.0.0.1:5432';

/** `away`: how many times Flui's database is asked in vain once the install has begun. */
const installed = async (away: number, cause = DOWN) => {
  const install: Record<string, unknown> = {};
  const operation: Record<string, unknown> = {};
  let left = away;
  const ask = () => {
    if (left-- > 0) throw new Error(DOWN);
  };
  const proc = Object.create(CatalogInstallProcessor.prototype);
  const sleep = jest.fn(async () => undefined);
  Object.assign(proc, {
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    sleep,
    installRepo: {
      findById: async () => {
        throw new Error(cause);
      },
      isWanted: async () => {
        ask();
        return true;
      },
      updateStatus: async (_id: string, status: string, error?: string) => {
        if (status !== CatalogInstallStatus.INSTALLING) ask();
        Object.assign(install, { status, error });
        return true;
      },
    },
    operationRepo: {
      update: async (_id: string, data: { status: OperationStatus }) => {
        if (data.status === OperationStatus.FAILED) ask();
        Object.assign(operation, data);
      },
    },
  });
  const ended = await proc
    .handleInstall({ data: { installId: 'i1', operationId: 'op-1' } })
    .then(
      () => null,
      (error: Error) => error.message,
    );
  return { install, operation, ended, sleep };
};

describe('an install that breaks off because the database of Flui is away', () => {
  it('is written down as failed once the database answers again', async () => {
    const { install, operation, ended } = await installed(4);
    expect(install.status).toBe(CatalogInstallStatus.FAILED);
    expect(operation.status).toBe(OperationStatus.FAILED);
    expect(ended).toBe(DOWN);
  });

  it('says so in words, on both, and not where the database is', async () => {
    const { install, operation } = await installed(4);
    expect(install.error).toMatch(/^Flui lost its own database/);
    expect(operation.errorMessage).toBe(install.error);
  });

  it('does not wait for ever', async () => {
    const { install, ended, sleep } = await installed(Infinity);
    expect(install.status).toBe(CatalogInstallStatus.INSTALLING);
    expect(ended).toBe(DOWN);
    expect(sleep.mock.calls.length).toBeLessThan(200);
  });

  it('keeps its own reason when it could be written at once', async () => {
    const { install, sleep } = await installed(0, 'Install i1 not found');
    expect(install).toEqual({
      status: CatalogInstallStatus.FAILED,
      error: 'Install i1 not found',
    });
    expect(sleep).not.toHaveBeenCalled();
  });
});
