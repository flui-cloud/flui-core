import { certificateLease, RENEW_BEFORE_MS } from './node-credentials.util';

describe('certificateLease', () => {
  it('mints one certificate and reuses it until shortly before it ends', async () => {
    let now = 0;
    let serial = 0;
    const mint = jest.fn(async () => {
      serial++;
      return {
        privateKey: `key-${serial}`,
        certificate: `cert-${serial}`,
        expiresAt: new Date(now + 15 * 60_000),
      };
    });
    const credentials = certificateLease(mint, () => now);

    expect(await credentials()).toEqual({
      privateKey: 'key-1',
      certificate: 'cert-1',
    });
    now += 15 * 60_000 - RENEW_BEFORE_MS - 1;
    expect((await credentials()).certificate).toBe('cert-1');
    now += 2;
    expect((await credentials()).certificate).toBe('cert-2');
    expect(mint).toHaveBeenCalledTimes(2);
  });
});
