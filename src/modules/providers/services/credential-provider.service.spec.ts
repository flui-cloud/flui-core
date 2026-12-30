jest.mock('@kubernetes/client-node', () => ({}));

import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { CredentialType } from '../../management/entities/credentials.entity';
import { CloudProvider } from '../enums/cloud-provider.enum';
import { NoSavedKeyException } from '../utils/no-saved-key.exception';
import { CredentialProviderService } from './credential-provider.service';

function make(rows: Array<Record<string, unknown>>) {
  return new CredentialProviderService(
    {} as never,
    {
      findByProviderAndPurpose: async () => rows,
      getEncryptedToken: async () => 'x',
    } as never,
    {
      decryptKeyFromString: () => {
        throw new Error('bad decrypt');
      },
    } as never,
  );
}

const failureOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (e: unknown) => e,
  );

describe('a key that is missing, and one that cannot be read', () => {
  const failures = (service: CredentialProviderService) =>
    Promise.all([
      failureOf(
        service.getActiveApiToken(CloudProvider.HETZNER, CredentialPurpose.DNS),
      ),
      failureOf(
        service.getActiveAccessKeyPair(
          CloudProvider.SCALEWAY,
          CredentialPurpose.DNS,
        ),
      ),
    ]);

  it('are told apart', async () => {
    for (const failure of await failures(make([]))) {
      expect(failure).toBeInstanceOf(NoSavedKeyException);
    }
    const row = { id: 'k', credential_type: CredentialType.ACCESS_KEY_SECRET };
    for (const failure of await failures(make([row]))) {
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(NoSavedKeyException);
    }
  });
});

it('gives back the fields a provider module asked for', async () => {
  const fields = { tenant: 't', clientSecret: 's' };
  const service = new CredentialProviderService(
    {} as never,
    {
      findByProviderAndPurpose: async () => [
        { credential_type: CredentialType.API_KEY, encrypted_token: 'other' },
        { credential_type: CredentialType.FIELDS, encrypted_token: 'sealed' },
      ],
    } as never,
    {
      decryptKeyFromString: (sealed: string) =>
        sealed === 'sealed' ? JSON.stringify(fields) : 'no',
    } as never,
  );
  expect(await service.getActiveFields('azure' as CloudProvider)).toEqual(
    fields,
  );
  expect(
    await failureOf(make([]).getActiveFields('azure' as CloudProvider)),
  ).toBeInstanceOf(NoSavedKeyException);
});
