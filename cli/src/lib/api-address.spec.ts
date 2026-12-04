import { AddressProbe, settleApiUrl } from './api-address';

const NIP = 'https://api.203-0-113-7.nip.io/api/v1';
const DOMAIN = 'https://api.example.com/api/v1';

function probe(
  answers: Record<string, { publicApiUrl?: string } | null>,
  accepted: string[] = [],
): AddressProbe & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async publicAddressAt(url) {
      asked.push(url);
      return answers[url] ?? null;
    },
    async accepts(url) {
      return accepted.includes(url);
    },
  };
}

describe('settleApiUrl', () => {
  it('moves a nip profile to the public address the installation names, once its key works there', async () => {
    const p = probe({ [NIP]: { publicApiUrl: 'https://api.example.com/' } }, [
      DOMAIN,
    ]);
    await expect(settleApiUrl([NIP], p)).resolves.toBe(DOMAIN);
  });

  it('stays where it is when its key is not accepted at the named address', async () => {
    const p = probe({ [NIP]: { publicApiUrl: 'https://api.example.com' } });
    await expect(settleApiUrl([NIP], p)).resolves.toBe(NIP);
  });

  it('keeps a custom domain over the nip fallback while the domain answers', async () => {
    const p = probe({
      [DOMAIN]: { publicApiUrl: 'https://api.example.com' },
      [NIP]: {},
    });
    await expect(settleApiUrl([DOMAIN, NIP], p)).resolves.toBe(DOMAIN);
    expect(p.asked).toEqual([DOMAIN]);
  });

  it('falls back to the nip address only when the profile address no longer answers', async () => {
    const p = probe({ [NIP]: {} });
    await expect(settleApiUrl([DOMAIN, NIP], p)).resolves.toBe(NIP);
  });

  it('settles nothing when no address answers', async () => {
    await expect(settleApiUrl([null, DOMAIN], probe({}))).resolves.toBeNull();
  });
});
