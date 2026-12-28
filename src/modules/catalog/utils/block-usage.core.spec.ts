import { readsBlock } from './block-usage.core';

const block = { slug: 'pg-ab12', k8sNamespace: 'p-web' };
const reveal = (v: string) => {
  if (!v.startsWith('sealed:')) throw new Error('not sealed');
  return v.slice('sealed:'.length);
};
const reader = (over: object) =>
  ({ k8sNamespace: 'p-web', env: [], ...over }) as never;

describe('whether an application uses a block', () => {
  it.each([
    [
      'its credentials',
      {
        env: [
          {
            name: 'P',
            value: '',
            externalSecretRef: { secretName: 'pg-ab12-secret', key: 'P' },
          },
        ],
      },
    ],
    [
      'its address',
      { env: [{ name: 'H', value: 'pg-ab12-svc.p-web.svc.cluster.local' }] },
    ],
    [
      'its address from another project',
      {
        k8sNamespace: 'p-other',
        env: [{ name: 'H', value: 'pg-ab12-svc.p-web.svc.cluster.local' }],
      },
    ],
    ['its pooler', { env: [{ name: 'H', value: 'pg-ab12-pooler:5432' }] }],
    [
      'a connection string kept secret',
      {
        env: [
          {
            name: 'URL',
            secret: true,
            value: 'sealed:postgres://u:p@pg-ab12-svc:5432/app',
          },
        ],
      },
    ],
    [
      'a configuration file',
      { configFiles: [{ path: '/c', content: 'host=pg-ab12-svc' }] },
    ],
  ])('sees %s', (_what, over) => {
    expect(readsBlock(reader(over), block, reveal)).toBe('yes');
  });

  it('does not mistake a block with a longer name for this one', () => {
    const env = [{ name: 'H', value: 'my-pg-ab12-svc.p-web' }];
    expect(readsBlock(reader({ env }), block, reveal)).toBe('no');
  });

  it('does not read a same-named secret of another project as this one', () => {
    const env = [
      {
        name: 'P',
        value: '',
        externalSecretRef: { secretName: 'pg-ab12-secret', key: 'P' },
      },
    ];
    expect(
      readsBlock(reader({ env, k8sNamespace: 'p-other' }), block, reveal),
    ).toBe('no');
  });

  const sealedByAnotherKey = Buffer.alloc(80, 7).toString('base64');

  it('does not know, when a secret value cannot be opened', () => {
    const env = [{ name: 'URL', secret: true, value: sealedByAnotherKey }];
    expect(readsBlock(reader({ env }), block, reveal)).toBe('unread');
  });

  it('still sees the address when another value cannot be opened', () => {
    const env = [
      { name: 'URL', secret: true, value: sealedByAnotherKey },
      { name: 'H', value: 'pg-ab12-svc' },
    ];
    expect(readsBlock(reader({ env }), block, reveal)).toBe('yes');
  });

  it('reads a secret that was stored as it is', () => {
    const env = (value: string) => [{ name: 'URL', secret: true, value }];
    expect(
      readsBlock(
        reader({ env: env('postgres://u:p@pg-ab12-svc:5432/app') }),
        block,
        reveal,
      ),
    ).toBe('yes');
    expect(
      readsBlock(reader({ env: env('just a password') }), block, reveal),
    ).toBe('no');
  });

  it.each([
    [
      'a file, at the start of a line',
      { configFiles: [{ path: '/c', content: 'x=1\npg-ab12-svc:5432' }] },
    ],
    [
      'a file, after a tab',
      { configFiles: [{ path: '/c', content: 'host\tpg-ab12-svc' }] },
    ],
    [
      'a file that escapes its own lines',
      { configFiles: [{ path: '/c', content: '{"a":"x\\npg-ab12-svc"}' }] },
    ],
    ['a command, on its second line', { startCommand: 'set -e\npg-ab12-svc' }],
    ['a part of the command', { command: ['sh', '-c', 'a\npg-ab12-svc'] }],
    ['capital letters', { env: [{ name: 'H', value: 'PG-AB12-SVC' }] }],
    ['an escaped address', { env: [{ name: 'H', value: 'x%2Fpg-ab12-svc' }] }],
    [
      'its highly available address',
      { env: [{ name: 'H', value: 'pg-ab12-ha-rw' }] },
    ],
    [
      'a companion',
      {
        companions: {
          sidecars: [
            {
              name: 's',
              image: 'i',
              env: [{ name: 'H', value: 'pg-ab12-svc' }],
            },
          ],
        },
      },
    ],
    [
      'a secret a companion takes',
      {
        companions: {
          initContainers: [
            {
              name: 's',
              image: 'i',
              env: [
                { name: 'P', secretRef: { name: 'pg-ab12-secret', key: 'P' } },
              ],
            },
          ],
        },
      },
    ],
    [
      'a secret mounted for a companion',
      {
        companions: {
          volumes: [{ name: 'v', secret: { secretName: 'pg-ab12-secret' } }],
        },
      },
    ],
    [
      'the service behind its pooler',
      { env: [{ name: 'H', value: 'pg-ab12-pooler-upstream:5432' }] },
    ],
    [
      'an address after an escaped character',
      { configFiles: [{ path: '/c', content: 'host\\u003dpg-ab12-svc' }] },
    ],
    ['a scheduled command', { scheduled: ['date\npg_dump -h pg-ab12-svc'] }],
  ])('sees %s', (_what, over) => {
    expect(readsBlock(reader(over), block, reveal)).toBe('yes');
  });

  it('sees the internal number address, when it is on record', () => {
    const known = { ...block, pooler: { upstreamClusterIP: '10.43.7.9' } };
    const at = (value: string) =>
      readsBlock(
        reader({ env: [{ name: 'H', value }] }),
        known as never,
        reveal,
      );
    expect(at('10.43.7.9:5432')).toBe('yes');
    expect(at('10.43.7.91')).toBe('no');
  });

  it.each(['pg-ab12', 'pg-ab12-', 'tcp://pg-ab12:5432'])(
    'cannot tell from its name alone: %s',
    (value) => {
      const env = [
        { name: 'NAME', value },
        { name: 'SUFFIX', value: 'svc' },
      ];
      expect(readsBlock(reader({ env }), block, reveal)).toBe('mentioned');
    },
  );
});
