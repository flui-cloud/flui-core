jest.mock('@kubernetes/client-node', () => ({}));

import { NotFoundException } from '@nestjs/common';
import { readPlaces } from '../utils/storage-access.util';
import { PlatformStorageAccessService } from './platform-storage-access.service';

const destination = (bucket: string) => ({ bucket });

const setup = (policy: unknown) => {
  const sealTo = jest.fn(async (_to: string, bytes: Buffer) =>
    Buffer.from(bytes.toString('utf-8').split('').reverse().join('')),
  );
  const service = new PlatformStorageAccessService(
    { platformPolicy: async () => policy } as never,
    {
      toCredentials: ({ bucket }: { bucket: string }) => ({
        bucket,
        endpoint: 'https://s3.example.test',
        region: 'r',
        pathPrefix: 'flui/c1',
        forcePathStyle: false,
        accessKey: 'ACCESS',
        secretKey: 'SECRET',
      }),
    } as never,
    { sealTo } as never,
  );
  return { service, sealTo };
};

describe('what opens the storage of the platform backup', () => {
  it('leaves only sealed to the key of the operator', async () => {
    const { service, sealTo } = setup({
      metadata: { platform: { recipient: 'age1me' } },
      destinations: [
        { enabled: true, destination: destination('one') },
        { enabled: false, destination: destination('paused') },
      ],
    });
    const access = await service.sealed();

    expect(access.recipient).toBe('age1me');
    expect(JSON.stringify(access)).not.toMatch(/SECRET|ACCESS/);
    const [to, bytes] = sealTo.mock.calls[0];
    expect(to).toBe('age1me');
    expect(readPlaces(bytes.toString('utf-8'))).toEqual([
      {
        bucket: 'one',
        endpoint: 'https://s3.example.test',
        region: 'r',
        prefix: 'flui/c1',
        forcePathStyle: false,
        accessKey: 'ACCESS',
        secretKey: 'SECRET',
      },
    ]);
  });

  it.each([
    null,
    { metadata: {}, destinations: [{ enabled: true, destination: {} }] },
    { metadata: { platform: { recipient: 'age1me' } }, destinations: [] },
  ])('says so when there is nothing to hand out', async (policy) => {
    await expect(setup(policy).service.sealed()).rejects.toThrow(
      NotFoundException,
    );
  });
});
