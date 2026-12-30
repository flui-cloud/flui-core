import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { CredentialPurpose } from '../enums/credential-purpose.enum';
import { ApiTokenRepository } from './api-token.repository';

describe('two keys saved for the same purpose', () => {
  const orderFor = async (purpose: CredentialPurpose) => {
    const find = jest.fn(async (_options: { order?: unknown }) => []);
    await new ApiTokenRepository({ find } as never).findByProviderAndPurpose(
      CloudProvider.HETZNER,
      purpose,
    );
    return find.mock.calls[0][0].order;
  };

  it('the newest DNS or storage key comes first, while the one before is removed', async () => {
    for (const purpose of [
      CredentialPurpose.DNS,
      CredentialPurpose.OBJECT_STORAGE,
    ]) {
      expect(await orderFor(purpose)).toEqual({ created_at: 'DESC' });
    }
  });

  it('account keys are read as before', async () => {
    expect(await orderFor(CredentialPurpose.COMPUTE)).toBeUndefined();
  });
});
