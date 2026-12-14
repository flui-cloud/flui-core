import {
  assertRequestToken,
  requestTokenHash,
} from './sandbox-trial-request-token';

describe('trial request token', () => {
  const token = 't'.repeat(40);
  const hash = requestTokenHash(token);

  it('lets the bearer of the configured token through', () => {
    expect(() => assertRequestToken(hash, `Bearer ${token}`)).not.toThrow();
  });

  it('refuses another token, a missing one, or one in another scheme', () => {
    for (const header of [
      `Bearer ${'u'.repeat(40)}`,
      undefined,
      `Basic ${token}`,
    ]) {
      expect(() => assertRequestToken(hash, header)).toThrow(
        expect.objectContaining({
          response: expect.objectContaining({
            code: 'TRIAL_REQUEST_TOKEN_INVALID',
          }),
        }),
      );
    }
  });

  it('answers as if the route did not exist while no token is configured', () => {
    expect(() => assertRequestToken(null, `Bearer ${token}`)).toThrow(
      expect.objectContaining({ status: 404 }),
    );
  });

  it('takes no token shorter than 32 characters', () => {
    expect(requestTokenHash('short')).toBeNull();
    expect(requestTokenHash(undefined)).toBeNull();
  });
});
