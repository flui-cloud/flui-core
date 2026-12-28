import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { CloudProvider } from '../enums/cloud-provider.enum';
import { HetznerDnsService } from '../services/hetzner-dns.service';
import { ScalewayDnsService } from '../implementations/scaleway/scaleway-dns.service';
import { dnsApiToken, dnsKeyPair } from './dns-key.util';
import { NoSavedKeyException } from './no-saved-key.exception';

function credentials(saved: string[]) {
  const read = async (
    _provider: string,
    purpose: CredentialPurpose = CredentialPurpose.COMPUTE,
  ): Promise<string> => {
    if (!saved.includes(purpose)) throw new NoSavedKeyException('none');
    return purpose;
  };
  return {
    getActiveApiToken: jest.fn(read),
    getActiveAccessKeyPair: jest.fn(
      async (provider: string, purpose?: CredentialPurpose) => {
        const secretKey = await read(provider, purpose);
        return { accessKey: `${secretKey}-id`, secretKey };
      },
    ),
  };
}

describe('the key used for DNS', () => {
  it('is the DNS one when it is connected', async () => {
    const both = credentials(['compute', 'dns']);
    expect(await dnsApiToken(both as never, CloudProvider.HETZNER)).toEqual({
      key: 'dns',
      source: 'dns',
    });
    expect(
      await dnsKeyPair(both as never, CloudProvider.SCALEWAY),
    ).toMatchObject({ key: { accessKey: 'dns-id' }, source: 'dns' });
  });

  it('is the account one otherwise, as before', async () => {
    const account = credentials(['compute']);
    expect(await dnsApiToken(account as never, CloudProvider.HETZNER)).toEqual({
      key: 'compute',
      source: 'account',
    });
    expect(
      await dnsKeyPair(account as never, CloudProvider.SCALEWAY),
    ).toMatchObject({ source: 'account' });
  });

  it('is not the account one when the DNS one is there and cannot be read', async () => {
    const unreadable = {
      getActiveApiToken: jest.fn(async (_p: string, purpose: string) => {
        if (purpose === 'dns') throw new NotFoundException('token x not found');
        return purpose;
      }),
    };
    await expect(
      dnsApiToken(unreadable as never, CloudProvider.HETZNER),
    ).rejects.toThrow(/cannot be read.*--for dns/);
  });

  it('does not hide a failure behind the account key', async () => {
    const broken = {
      getActiveApiToken: jest.fn().mockRejectedValue(new Error('db down')),
    };
    await expect(
      dnsApiToken(broken as never, CloudProvider.HETZNER),
    ).rejects.toThrow('db down');
  });

  it.each([
    [
      'Hetzner',
      (c: never): unknown => new HetznerDnsService(new ConfigService(), c),
    ],
    ['Scaleway', (c: never): unknown => new ScalewayDnsService(c)],
  ])('is what zones at %s are read with', async (_name, build) => {
    const both = credentials(['compute', 'dns']);
    const service = build(both as never) as {
      createZonesApi(): Promise<unknown>;
    };
    await service.createZonesApi();
    const purposes = both.getActiveApiToken.mock.calls.map((c) => c[1]);
    expect(new Set(purposes)).toEqual(new Set([CredentialPurpose.DNS]));
  });
});
