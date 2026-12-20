jest.mock('@kubernetes/client-node', () => ({}));

import { OidcIdentityDirectory } from './oidc-identity-directory.service';
import {
  resolveProviderHost,
  resolveProviderPublicHost,
} from './oidc-provider-admin.service';

const USER = { id: 'u-1', userName: 'ada@example.com' };

function directory() {
  const provider = {
    getUser: jest.fn(async () => USER),
    setUserPassword: jest.fn(async () => undefined),
    createInviteCode: jest.fn(async () => ({ code: 'C0DE', orgId: 'org-1' })),
  };
  const clusters = {
    findOne: jest.fn(async () => ({
      masterIpAddress: '203.0.113.10',
      nipHostnameToken: 'calm-otter',
    })),
  };
  return {
    provider,
    service: new OidcIdentityDirectory(
      provider as never,
      clusters as never,
      {} as never,
    ),
  };
}

describe('the identity directory reaches the provider at its public address', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.ZITADEL_SERVICE_ACCOUNT_PAT = 'pat';
    delete process.env.OIDC_ISSUER;
    delete process.env.ZITADEL_ISSUER;
    delete process.env.OIDC_INVITE_LINK_TEMPLATE;
  });
  afterAll(() => {
    process.env = saved;
  });

  it('so the password email points at the domain people sign in on', async () => {
    process.env.OIDC_ISSUER = 'https://auth.example.com';
    const { service, provider } = directory();
    await service.resetPassword(USER.id, false);
    expect(provider.setUserPassword).toHaveBeenCalledWith(
      'pat',
      'auth.example.com',
      USER.id,
      expect.any(String),
      true,
    );
  });

  it('and the invitation link opens on that domain', async () => {
    process.env.OIDC_ISSUER = 'https://auth.example.com/';
    const { service } = directory();
    const invite = await service.resetPassword(USER.id, true);
    expect(invite.inviteLink).toMatch(
      /^https:\/\/auth\.example\.com\/ui\/login\/user\/invite\?/,
    );
  });

  it('uses the installation address while no issuer is known', async () => {
    const { service, provider } = directory();
    await service.resetPassword(USER.id, false);
    expect(provider.setUserPassword).toHaveBeenCalledWith(
      'pat',
      'auth.calm-otter.203-0-113-10.nip.io',
      USER.id,
      expect.any(String),
      true,
    );
  });
});

describe('resolveProviderPublicHost', () => {
  it('reads the host of the issuer, whatever its form', () => {
    expect(
      resolveProviderPublicHost({ OIDC_ISSUER: 'https://auth.example.com/' }),
    ).toBe('auth.example.com');
    expect(
      resolveProviderPublicHost({ ZITADEL_ISSUER: ' http://auth.local:8080 ' }),
    ).toBe('auth.local:8080');
    expect(resolveProviderPublicHost({})).toBe('');
  });
});

describe('resolveProviderHost', () => {
  const cluster = { masterIpAddress: '203.0.113.7', nipHostnameToken: null };

  it('names the provider by its issuer on an installation born on a domain', () => {
    expect(
      resolveProviderHost(cluster, {
        OIDC_ISSUER: 'https://auth.stage.example.com',
      }),
    ).toBe('auth.stage.example.com');
  });

  it('falls back to the nip.io name when no issuer was ever set', () => {
    expect(resolveProviderHost(cluster, {})).toMatch(/^auth\..*nip\.io$/);
  });
});
