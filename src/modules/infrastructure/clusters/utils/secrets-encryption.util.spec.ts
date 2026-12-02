import { encryptsSecrets } from './secrets-encryption.util';

describe('whether a K3s server encrypts secrets at rest', () => {
  it.each([
    [
      '["server","--cluster-init","--secrets-encryption","--disable","servicelb"]',
      true,
    ],
    ['["server","--secrets-encryption=true"]', true],
    ['["server","--cluster-init","--disable","servicelb"]', false],
    ['not json', false],
    [undefined, false],
  ])('%s → %s', (args, expected) => {
    expect(encryptsSecrets(args as string | undefined)).toBe(expected);
  });
});
