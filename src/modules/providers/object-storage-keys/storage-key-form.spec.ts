import { ConnectionField } from '../module-host/contract.generated';
import { addressWith, keyFields, settingsOf } from './storage-key-form';

const field = (key: string, required = true) =>
  ({
    key,
    label: `The ${key}`,
    providerLabel: key,
    hint: `where ${key} is`,
    secret: key === 'secretKey',
    required,
    format: 'text',
  }) as ConnectionField;

const FIELDS = [
  field('accessKey'),
  field('secretKey'),
  field('namespace'),
  field('folder', false),
];

describe('what is asked to connect a storage key', () => {
  it('is a key pair, unless the provider asks for more', () => {
    expect(keyFields().map(({ key, secret }) => [key, secret])).toEqual([
      ['accessKey', false],
      ['secretKey', true],
    ]);
    expect(keyFields(FIELDS)[2]).toEqual({
      key: 'namespace',
      label: 'The namespace',
      hint: 'where namespace is',
      secret: false,
      required: true,
    });
  });

  it('keeps the fields beside the key, and never the key', () => {
    expect(settingsOf(FIELDS, { namespace: ' acme ' })).toEqual({
      namespace: 'acme',
    });
    expect(settingsOf()).toEqual({});
    expect(() => settingsOf(FIELDS, {})).toThrow('The namespace is required');
    expect(() =>
      settingsOf(FIELDS, { namespace: 'acme', secretKey: 'x' }),
    ).toThrow('Not asked for: secretKey');
  });

  it.each(['acme.evil.example/', 'a@b', 'a:1', 'a#b', '{x}'])(
    'refuses %s, which would change where the address goes',
    (namespace) => {
      expect(() => settingsOf(FIELDS, { namespace })).toThrow(
        'does not look right',
      );
    },
  );

  it('fills an address, and leaves visible what it does not know', () => {
    const address = 'https://{namespace}.storage.example';
    expect(addressWith(address, { namespace: 'acme' })).toBe(
      'https://acme.storage.example',
    );
    expect(addressWith(address)).toBe(address);
  });
});
