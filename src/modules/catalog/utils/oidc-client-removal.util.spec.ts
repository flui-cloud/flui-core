jest.mock('jose', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));

import { removeOidcClient } from './oidc-client-removal.util';

const CLIENT = { oidcAppId: 'a', oidcProjectId: 'p' };
const CLUSTER = { masterIpAddress: '203.0.113.7' } as never;

describe('the client of an install on the sign-in service of Flui', () => {
  const before = process.env.ZITADEL_SERVICE_ACCOUNT_PAT;
  beforeEach(() => {
    process.env.ZITADEL_SERVICE_ACCOUNT_PAT = 'test-only';
  });
  afterEach(() => {
    if (before === undefined) delete process.env.ZITADEL_SERVICE_ACCOUNT_PAT;
    else process.env.ZITADEL_SERVICE_ACCOUNT_PAT = before;
  });

  const remove = (deleteOidcApp: jest.Mock, cluster = CLUSTER) =>
    removeOidcClient(CLIENT, cluster, { oidcProvider: { deleteOidcApp } });
  const answers = (status: number) =>
    jest
      .fn()
      .mockRejectedValue(
        Object.assign(new Error(`HTTP ${status}`), { response: { status } }),
      );

  it('is removed, and one already gone is fine', async () => {
    const done = jest.fn().mockResolvedValue(undefined);
    await expect(remove(done)).resolves.toBe(true);
    expect(done).toHaveBeenCalledWith(
      'test-only',
      expect.any(String),
      'p',
      'a',
    );
    await expect(remove(answers(404))).resolves.toBe(true);
  });

  it('is not taken for gone when the service refuses or cannot be reached', async () => {
    await expect(remove(answers(403))).rejects.toThrow('HTTP 403');
    await expect(
      remove(jest.fn().mockRejectedValue(new Error('timeout'))),
    ).rejects.toThrow('timeout');
    await expect(remove(jest.fn(), null as never)).rejects.toThrow('no access');
  });

  it('is nothing to do for an install without one', async () => {
    const asked = jest.fn();
    await removeOidcClient({}, null, {
      oidcProvider: { deleteOidcApp: asked },
    });
    expect(asked).not.toHaveBeenCalled();
  });
});
