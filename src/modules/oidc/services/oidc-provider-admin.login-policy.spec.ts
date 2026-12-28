jest.mock('@kubernetes/client-node', () => ({}));

import { of, throwError } from 'rxjs';
import {
  OidcProviderAdminClient,
  policySettings,
} from './oidc-provider-admin.service';

describe('opening self-registration', () => {
  const stored = {
    details: { sequence: '3' },
    isDefault: false,
    allowUsernamePassword: true,
    allowRegister: false,
    allowExternalIdp: true,
    passwordCheckLifetime: '864000s',
    externalLoginCheckLifetime: '864000s',
    mfaInitSkipLifetime: '2592000s',
    secondFactorCheckLifetime: '64800s',
    multiFactorCheckLifetime: '43200s',
    passwordlessType: 'PASSWORDLESS_TYPE_ALLOWED',
    allowDomainDiscovery: true,
    idps: [{ idpId: 'gh' }],
  };

  const build = () => {
    const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
    const http = {
      get: jest.fn(() => of({ data: { policy: stored } })),
      put: jest.fn((_u: string, body: Record<string, unknown>) => {
        sent.push({ method: 'put', body });
        return of({ data: {} });
      }),
      post: jest.fn((_u: string, body: Record<string, unknown>) => {
        sent.push({ method: 'post', body });
        return of({ data: {} });
      }),
    };
    const service = new OidcProviderAdminClient(http as never);
    return { service, sent };
  };

  it('keeps every other setting, so a password check never expires at once', async () => {
    const { service, sent } = build();
    const policy = await service.getLoginPolicy('pat', 'auth.example');

    await service.openSelfRegistration('pat', 'auth.example', policy);

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('put');
    expect(sent[0].body).toMatchObject({
      allowRegister: true,
      passwordCheckLifetime: '864000s',
      mfaInitSkipLifetime: '2592000s',
      passwordlessType: 'PASSWORDLESS_TYPE_ALLOWED',
      allowDomainDiscovery: true,
    });
    expect(sent[0].body).not.toHaveProperty('details');
    expect(sent[0].body).not.toHaveProperty('idps');
  });

  it('sends back only what can be written', () => {
    expect(Object.keys(policySettings(stored))).not.toEqual(
      expect.arrayContaining(['details', 'isDefault', 'idps']),
    );
  });
});

describe('what is asked after the password', () => {
  const FACTORS = {
    secondFactors: ['SECOND_FACTOR_TYPE_OTP', 'SECOND_FACTOR_TYPE_U2F'],
    multiFactors: ['MULTI_FACTOR_TYPE_U2F_WITH_VERIFICATION'],
  };
  const build = (
    policy: Record<string, unknown>,
    failure?: unknown,
    before?: string,
  ) => {
    let mark = before;
    const encoded = () => mark && Buffer.from(mark).toString('base64');
    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
    const http = {
      get: jest.fn((url: string) =>
        url.includes('/metadata/')
          ? of({ data: { metadata: { value: encoded() } } })
          : of({ data: { policy } }),
      ),
      put: jest.fn((_url: string, _body: Record<string, unknown>) =>
        of({ data: {} }),
      ),
      post: jest.fn((url: string, body: Record<string, unknown>) => {
        if (url.includes('/metadata/')) {
          mark = Buffer.from(String(body.value), 'base64').toString();
          return of({ data: {} });
        }
        posted.push({ url: url.replace(/^.*\/policies\/login/, ''), body });
        return failure ? throwError(() => failure) : of({ data: {} });
      }),
    };
    return {
      service: new OidcProviderAdminClient(http as never),
      posted,
      http,
      mark: () => mark,
    };
  };

  it('goes with a policy written for the first time', async () => {
    const { service, posted } = build({ isDefault: true, ...FACTORS });
    const policy = await service.getLoginPolicy('pat', 'auth.example');

    await service.openSelfRegistration('pat', 'auth.example', policy);

    expect(posted).toEqual([
      { url: '', body: expect.objectContaining(FACTORS) },
    ]);
  });

  it('is not sent with a change, which the provider keeps by itself', async () => {
    const { service, http } = build({ isDefault: false, ...FACTORS });
    const policy = await service.getLoginPolicy('pat', 'auth.example');

    await service.openSelfRegistration('pat', 'auth.example', policy);

    expect(http.put.mock.calls[0][1]).not.toHaveProperty('secondFactors');
  });

  it('is put back where a policy lost it', async () => {
    const { service, posted, mark } = build({ isDefault: false });

    await expect(
      service.restoreSecondFactors('pat', 'auth.example'),
    ).resolves.toBe(true);
    expect(posted).toEqual([
      { url: '/second_factors', body: { type: 'SECOND_FACTOR_TYPE_OTP' } },
      { url: '/second_factors', body: { type: 'SECOND_FACTOR_TYPE_U2F' } },
      {
        url: '/multi_factors',
        body: { type: 'MULTI_FACTOR_TYPE_U2F_WITH_VERIFICATION' },
      },
    ]);
    expect(mark()).toBe('kept');
  });

  it('is put back once: a list emptied later was emptied on purpose', async () => {
    const { service, posted } = build({ isDefault: false }, undefined, 'kept');
    await expect(
      service.restoreSecondFactors('pat', 'auth.example'),
    ).resolves.toBe(false);
    expect(posted).toEqual([]);
  });

  it('is finished where it stopped half way', async () => {
    const half = { secondFactors: ['SECOND_FACTOR_TYPE_OTP'] };
    const { service, posted, mark } = build(half, undefined, 'restoring');
    await expect(
      service.restoreSecondFactors('pat', 'auth.example'),
    ).resolves.toBe(true);
    expect(posted).toHaveLength(3);
    expect(mark()).toBe('kept');
  });

  it.each([
    ['the default policy', { isDefault: true }],
    [
      'a policy somebody narrowed',
      { isDefault: false, secondFactors: ['SECOND_FACTOR_TYPE_OTP'] },
    ],
  ])('leaves %s alone', async (_case, policy) => {
    const { service, posted } = build(policy);
    await expect(
      service.restoreSecondFactors('pat', 'auth.example'),
    ).resolves.toBe(false);
    expect(posted).toEqual([]);
  });

  it('accepts that another copy put it back first, and nothing else', async () => {
    const there = build({}, { response: { status: 409 } });
    await expect(
      there.service.restoreSecondFactors('pat', 'auth.example'),
    ).resolves.toBe(true);
    const broken = build({}, { response: { status: 500 } });
    await expect(
      broken.service.restoreSecondFactors('pat', 'auth.example'),
    ).rejects.toEqual({ response: { status: 500 } });
    expect(broken.mark()).toBe('restoring');
  });
});
