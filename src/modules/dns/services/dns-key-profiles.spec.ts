jest.mock('@kubernetes/client-node', () => ({}));

import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { ModuleCallError } from '../../providers/module-host/module-error';
import { NoSavedKeyException } from '../../providers/utils/no-saved-key.exception';
import { DnsKeyProfiles } from './dns-key-profiles';
import { DnsKeyService } from './dns-key.service';

const field = (key: string, savedAs: string, secret: boolean) => ({
  key,
  label: key,
  hint: `where ${key} is`,
  secret,
  required: true,
  savedAs,
  format: secret ? 'pem' : 'text',
});

const denied = () =>
  new ModuleCallError({ code: 'invalid_credentials', message: 'not known' });

/** A provider that came as a module, whose keys start to work after a while. */
function acme({
  refusals = 0,
  settlesIn = 20,
  account = '',
  keyRequired = false,
} = {}) {
  let left = refusals;
  const records: Array<{ recordId: string; name: string; type: string }> = [];
  const answer = <T>(value: T) => {
    if (left-- > 0) throw denied();
    return value;
  };
  const dns = {
    listZones: jest.fn(async () => answer([{ zoneId: 'shop.test' }])),
    listRecords: async () => [...records],
    createRecord: async ({ name, type }: { name: string; type: string }) => {
      records.push({ recordId: name, name, type });
      return { recordId: name };
    },
    deleteRecord: async (_zone: string, id: string) => {
      records.splice(
        records.findIndex(({ recordId }) => recordId === id),
        1,
      );
    },
  };
  const source = {
    provider: 'acme',
    name: 'Acme Zones',
    settlesIn,
    keyRequired,
    connection: {
      fields: [
        field('keyId', 'accessKey', false),
        field('keySecret', 'secretKey', true),
      ],
    },
    saved: async (purpose: CredentialPurpose) => {
      if (purpose === CredentialPurpose.DNS || !account) {
        throw new NoSavedKeyException();
      }
      return { accessKey: 'whole', secretKey: account };
    },
    open: jest.fn(() => dns),
  };
  const access = {
    createAccessKeyPair: jest.fn(async () => ({ id: 'new' })),
    deleteActiveProviderCredentials: jest.fn(),
  };
  const profiles = new DnsKeyProfiles(
    { get: () => undefined } as never,
    { dns: [source] } as never,
  );
  const service = new DnsKeyService(
    access as never,
    {} as never,
    {} as never,
    {
      find: async () => [
        {
          zoneName: 'shop.test',
          dnsProvider: 'acme',
          providerZoneId: 'shop.test',
        },
      ],
    } as never,
    { find: async () => [] } as never,
    profiles,
    {} as never,
  );
  Object.assign(service, { askAgainAfterMs: 1, retryDeleteAfterMs: 1 });
  const connect = (fields: Record<string, string>) =>
    service.connect('acme' as never, { fields });
  return { service, access, source, dns, connect };
}

const KEY = { accessKey: ' id ', secretKey: ' narrow ' };

describe('the DNS key of a provider that came as a module', () => {
  it('asks for what the module asks, under the names Flui saves', () => {
    expect(acme().service.form('acme' as never)).toEqual({
      provider: 'acme',
      name: 'Acme Zones',
      fields: [
        expect.objectContaining({ key: 'accessKey', format: 'text' }),
        expect.objectContaining({ key: 'secretKey', format: 'pem' }),
      ],
      settlesInSeconds: 20,
    });
  });

  it('is tried on the domains in use and kept for them only', async () => {
    const { access, source, connect } = acme();
    await connect(KEY);
    expect(source.open).toHaveBeenCalledWith({
      accessKey: 'id',
      secretKey: 'narrow',
    });
    expect(access.createAccessKeyPair).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'acme',
        secretKey: 'narrow',
        purpose: CredentialPurpose.DNS,
      }),
    );
  });

  it('waits for a key just made to be accepted', async () => {
    const { access, connect } = acme({ refusals: 3 });
    await connect(KEY);
    expect(access.createAccessKeyPair).toHaveBeenCalled();
  });

  it('does not wait where a new key works at once', async () => {
    const { dns, access, connect } = acme({ refusals: 3, settlesIn: 0 });
    await expect(connect(KEY)).rejects.toThrow(/did not accept/);
    expect(dns.listZones).toHaveBeenCalledTimes(1);
    expect(access.createAccessKeyPair).not.toHaveBeenCalled();
  });

  it('says when the account alone opens no domains', async () => {
    const status = (over: object) =>
      acme(over).service.status('acme' as never, false);
    expect(await status({ keyRequired: true })).toMatchObject({
      required: true,
      source: null,
    });
    expect(await status({ account: 'whole' })).not.toHaveProperty('required');
  });

  it('refuses the key of the whole account, and a form left half empty', async () => {
    await expect(acme({ account: 'narrow' }).connect(KEY)).rejects.toThrow(
      /whole Acme Zones account/,
    );
    await expect(acme().connect({ accessKey: 'id' })).rejects.toThrow(
      /keySecret/,
    );
  });
});
