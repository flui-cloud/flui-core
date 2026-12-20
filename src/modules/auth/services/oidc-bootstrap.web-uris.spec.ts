jest.mock('@kubernetes/client-node', () => ({}));

import {
  buildWebPostLogoutUris,
  buildWebRedirectUris,
} from './oidc-bootstrap.service';

describe('where the identity provider sends a person back to the dashboard', () => {
  it('is the dashboard address the installer gave it', () => {
    expect(
      buildWebRedirectUris('203.0.113.7', null, {
        FRONTEND_URL: 'https://dashboard.stage.example.com/',
      })[0],
    ).toBe('https://dashboard.stage.example.com/auth/callback');
    expect(
      buildWebPostLogoutUris('203.0.113.7', null, {
        FRONTEND_URL: 'https://dashboard.stage.example.com',
      }).slice(0, 2),
    ).toEqual([
      'https://dashboard.stage.example.com',
      'https://dashboard.stage.example.com/login?loggedOut=true',
    ]);
  });

  it('is the nip.io name when the installation never had one', () => {
    expect(buildWebRedirectUris('203.0.113.7', null, {})[0]).toMatch(
      /^https:\/\/app\..*nip\.io\/auth\/callback$/,
    );
  });

  it('lists a local development address once, even when it is the dashboard address', () => {
    const uris = buildWebRedirectUris('203.0.113.7', null, {
      FRONTEND_URL: 'http://localhost:4200',
    });
    expect(uris).toEqual(['http://localhost:4200/auth/callback']);
  });
});
