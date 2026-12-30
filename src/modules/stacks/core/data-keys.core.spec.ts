jest.mock('@kubernetes/client-node', () => ({}));

import type { SnapshotComponent, StackSnapshot } from './stack-snapshot.core';
import { dataKeysOf, mayEncrypt, withOriginals } from './data-keys.core';

const PASSWORD = { original: { why: 'secret' } };
const component = (
  label: string,
  variables: object[],
  more: object = {},
): SnapshotComponent =>
  ({
    applicationId: `id-${label}`,
    label,
    name: label,
    install: null,
    part: null,
    image: { ref: 'ghcr.io/acme/shop:1' },
    configuration: {},
    variables,
    ...more,
  }) as unknown as SnapshotComponent;
const found = (
  components: SnapshotComponent[],
  installs: Array<{ id: string; definition: { slug: string } }> = [],
) =>
  dataKeysOf({ components, installs } as unknown as StackSnapshot).map(
    (k) => `${k.component} ${k.variable} ${k.known ? 'known' : 'by name'}`,
  );

describe('the keys some of the data can only be read with', () => {
  it.each([
    'FIELD_ENCRYPTION_KEY',
    'ENCRYPTION_KEY_V2',
    'ENCRYPT_SECRET',
    'FERNET_KEYS',
    'APP_CIPHER_KEY',
    'AES_KEY',
    'MASTER_KEY',
    'ZITADEL_MASTERKEY',
    'LITELLM_SALT_KEY',
  ])('are known by a name like %s', (name) => {
    expect(found([component('api', [{ name, ...PASSWORD }])])).toEqual([
      `api ${name} by name`,
    ]);
  });

  it.each([
    'STRIPE_KEY',
    'SESSION_SECRET',
    'PASSWORD_SALT_ROUNDS',
    'ENCRYPTION_KEY_URL',
    'MASTER_PASSWORD',
  ])('are not what %s is', (name) => {
    expect(found([component('api', [{ name, ...PASSWORD }])])).toEqual([]);
  });

  it('are only what is a secret, or drawn for each install', () => {
    const name = 'ENCRYPTION_KEY';
    const of = (more: object) => found([component('api', [{ name, ...more }])]);
    expect(of({ original: null })).toEqual([]);
    expect(of({ original: { why: 'address' } })).toEqual([]);
    expect(of({ draws: 'password' })).toEqual(['api ENCRYPTION_KEY by name']);
  });

  it('are the ones Flui knows of what came from the catalog', () => {
    const part = component(
      'crm-server',
      [
        { name: 'APP_SECRET', ...PASSWORD },
        { name: 'SMTP_PASSWORD', ...PASSWORD },
      ],
      { install: 'i1', part: 'server' },
    );
    const installs = [{ id: 'i1', definition: { slug: 'twenty' } }];
    expect(found([part], installs)).toEqual(['crm-server APP_SECRET known']);
    expect(found([part])).toEqual([]);
  });

  it.each([
    ['APP_KEY', true],
    ['SECRET_KEY', true],
    ['DJANGO_SECRET_KEY', true],
    ['SECRET_KEY_BASE', true],
    ['STRIPE_SECRET_KEY', false],
    ['AWS_SECRET_KEY', false],
    ['ALGOLIA_APP_KEY', false],
    ['SESSION_SECRET', false],
  ])('may be in %s: %s', (name, yes) => {
    expect(mayEncrypt(name)).toBe(yes);
  });

  it('are never those of a database itself', () => {
    const db = component('db', [{ name: 'PGCRYPTO_KEY', ...PASSWORD }], {
      configuration: { labels: { 'flui.cloud/db-engine': 'postgres' } },
    });
    expect(found([db])).toEqual([]);
  });

  it('are taken along one by one, next to the other answers', () => {
    const answers = { api: { LOG_LEVEL: { use: 'nothing' as const } } };
    const key = { component: 'api', variable: 'SALT_KEY' };
    expect(
      withOriginals(answers, [
        { ...key, use: 'original' },
        { ...key, variable: 'AES_KEY', use: 'new' },
      ]),
    ).toEqual({
      api: { LOG_LEVEL: { use: 'nothing' }, SALT_KEY: { use: 'source' } },
    });
    expect(answers).toEqual({ api: { LOG_LEVEL: { use: 'nothing' } } });
  });
});
