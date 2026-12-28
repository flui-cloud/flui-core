jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('libsodium-wrappers', () => ({}));

import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { CatalogInstallProcessor } from './catalog-install.processor';

const waited = (restored: boolean, status = ApplicationStatus.DEGRADED) => {
  const proc = Object.create(CatalogInstallProcessor.prototype);
  Object.assign(proc, {
    deployConfig: { getImageDownloadGraceMs: () => 5 },
    operationRepo: {
      findOne: async () => ({ status: OperationStatus.COMPLETED }),
    },
    applicationRepo: { findById: async () => ({ status }) },
  });
  return proc.waitForDeployOperation('op', 'app', 5, 1, restored);
};

describe('an install whose database was declared and does not answer yet', () => {
  it('is done when the restore that made it follows it from there', async () => {
    expect(await waited(true)).toEqual({ ok: true });
  });

  it('is not done for anyone else', async () => {
    expect((await waited(false)).ok).toBe(false);
  });

  it('is not done when it is being removed', async () => {
    expect((await waited(true, ApplicationStatus.DELETING)).ok).toBe(false);
  });
});
