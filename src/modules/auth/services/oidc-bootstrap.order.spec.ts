jest.mock('@kubernetes/client-node', () => ({}));

import { OidcBootstrapService } from './oidc-bootstrap.service';

describe('setting sign-in up again', () => {
  const before = { ...process.env };
  afterEach(() => {
    process.env = { ...before };
  });

  it('answers with the new identifiers before the cluster announces them', async () => {
    process.env.AUTH_MODE = 'oidc';
    process.env.OIDC_CLI_CLIENT_ID = 'cli-of-the-fresh-one';
    delete process.env.OIDC_AUDIENCE;

    const service = Object.create(OidcBootstrapService.prototype);
    const done = async () => undefined;
    let answered: unknown;
    Object.assign(service, {
      logger: { log: jest.fn(), warn: jest.fn() },
      clusterRepository: {
        findOne: async () => ({ id: 'c1', masterIpAddress: '203.0.113.7' }),
      },
      oidcProvider: {
        isReady: async () => true,
        verifyPat: async () => 'flui',
        ensureRoleAssertionFlags: done,
      },
      oidcBranding: { ensureBranding: done },
      getKubeconfig: done,
      readOrInjectPat: async () => 'pat',
      ensureProject: async () => ({ id: 'p1' }),
      ensureRoles: done,
      ensureOidcApp: async () => ({ appId: 'a1', clientId: 'web-restored' }),
      ensureCliApp: async () => ({ clientId: 'cli-restored' }),
      ensureMcpAppNonFatal: done,
      grantAdminRole: async () => true,
      ensureBootstrapAdmin: done,
      patchClusterConfigs: async () => {
        answered = await service.getPublicOidcConfig();
        return true;
      },
    });
    await service.bootstrap();

    expect(answered).toMatchObject({
      clientId: 'web-restored',
      cliClientId: 'cli-restored',
    });
  });
});
