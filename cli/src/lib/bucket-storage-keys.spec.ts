import { bucketStorageKeys, StorageKeySources } from './bucket-storage-keys';

function sources(
  over: Partial<StorageKeySources> = {},
): StorageKeySources & { asked: string[]; said: string[] } {
  const asked: string[] = [];
  const said: string[] = [];
  return {
    env: {},
    scalewayKeyInProfile: () => null,
    ask: async (label) => {
      asked.push(label);
      return `typed-${asked.length}`;
    },
    say: (line) => said.push(line),
    ...over,
    asked,
    said,
  };
}

const SCW = 'https://s3.fr-par.scw.cloud';

describe('bucketStorageKeys', () => {
  it('takes both keys from the environment first', async () => {
    const src = sources({
      env: { FLUI_STORAGE_ACCESS_KEY: 'a', FLUI_STORAGE_SECRET_KEY: 's' },
      scalewayKeyInProfile: () => ({ accessKey: 'pa', secretKey: 'ps' }),
    });
    await expect(bucketStorageKeys(SCW, src)).resolves.toEqual({
      accessKey: 'a',
      secretKey: 's',
    });
    expect(src.asked).toEqual([]);
  });

  it("uses the profile's Scaleway key for a Scaleway bucket", async () => {
    const src = sources({
      scalewayKeyInProfile: () => ({ accessKey: 'pa', secretKey: 'ps' }),
    });
    await expect(bucketStorageKeys(SCW, src)).resolves.toEqual({
      accessKey: 'pa',
      secretKey: 'ps',
    });
    expect(src.asked).toEqual([]);
    expect(src.said[0]).toMatch(/Scaleway key stored in this profile/);
  });

  it('says how to store the Scaleway key when the profile has none, then asks for it by name', async () => {
    const src = sources();
    await bucketStorageKeys(SCW, src);
    expect(src.said[0]).toMatch(/flui config set scaleway/);
    expect(src.asked).toEqual([
      'Scaleway Access Key ID: ',
      'Scaleway Secret Key: ',
    ]);
  });

  it('never offers a Scaleway key for a Hetzner bucket', async () => {
    const src = sources({
      scalewayKeyInProfile: () => ({ accessKey: 'pa', secretKey: 'ps' }),
    });
    await bucketStorageKeys('fsn1.your-objectstorage.com', src);
    expect(src.said[0]).toMatch(/API token does not open object storage/);
    expect(src.asked[0]).toBe('Hetzner object storage access key: ');
  });

  it('asks plainly for an address it does not know', async () => {
    const src = sources();
    await bucketStorageKeys('https://minio.example.org', src);
    expect(src.asked).toEqual([
      'Object storage access key: ',
      'Object storage secret key: ',
    ]);
  });

  it('takes the keys the vault keeps before asking', async () => {
    const src = sources({
      keptInVault: async () => ({ accessKey: 'va', secretKey: 'vs' }),
    });
    await expect(
      bucketStorageKeys('https://s3.example.test', src),
    ).resolves.toEqual({ accessKey: 'va', secretKey: 'vs' });
    expect(src.asked).toEqual([]);
  });
});
