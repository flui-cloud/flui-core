import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CredentialType } from '../entities/credentials.entity';
import { ProviderCredentialsDto } from './credentials.dto';

const refused = async (fields: unknown, type = CredentialType.FIELDS) => {
  const errors = await validate(
    plainToInstance(ProviderCredentialsDto, { type, fields }),
  );
  return errors.some(({ property }) => property === 'fields');
};

describe('the fields of a provider', () => {
  it('are texts of a reasonable size', async () => {
    expect(await refused({ tenant: 't', secret: 'x'.repeat(5000) })).toBe(
      false,
    );
    for (const wrong of [
      undefined,
      null,
      [],
      {},
      'text',
      { tenant: 1 },
      { tenant: { inner: 'x' } },
      { tenant: 'x'.repeat(20_001) },
      Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`f${i}`, 'x'])),
    ]) {
      expect(await refused(wrong)).toBe(true);
    }
  });

  it('are not asked for with another kind of credentials', async () => {
    expect(await refused(undefined, CredentialType.API_KEY)).toBe(false);
  });
});
