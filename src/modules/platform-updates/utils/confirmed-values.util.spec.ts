import { confirmRefusal, seenFor } from './confirmed-values.util';

const ctx = (over: Partial<Parameters<typeof confirmRefusal>[2]> = {}) => ({
  placeholders: new Set([
    'FLUI_BASE_DOMAIN',
    'OIDC_ISSUER',
    'POSTGRES_PASSWORD',
  ]),
  secretVariables: new Set(['POSTGRES_PASSWORD']),
  record: {
    source: 'reconstructed' as const,
    values: { CLUSTER_NAME: 'control', OIDC_ISSUER: 'https://auth.x.io' },
    confirmed: ['OIDC_ISSUER'],
  },
  ...over,
});

describe('confirmRefusal', () => {
  it('accepts a value the record lacks, and one confirmed before', () => {
    expect(
      confirmRefusal('FLUI_BASE_DOMAIN', 'panda.1-2-3-4.nip.io', ctx()),
    ).toBeNull();
    expect(
      confirmRefusal('OIDC_ISSUER', 'https://auth.panda.1-2-3-4.nip.io', ctx()),
    ).toBeNull();
  });

  it('refuses a variable the release does not use, and a secret', () => {
    expect(confirmRefusal('NOT_USED', 'x', ctx())).toMatch(/use no NOT_USED/);
    expect(confirmRefusal('POSTGRES_PASSWORD', 'x', ctx())).toMatch(/secret/);
  });

  it('never replaces what the installer or a proof recorded', () => {
    expect(
      confirmRefusal(
        'FLUI_BASE_DOMAIN',
        'x.io',
        ctx({
          placeholders: new Set(['FLUI_BASE_DOMAIN']),
          record: {
            source: 'installer',
            values: { FLUI_BASE_DOMAIN: 'y.io' },
            confirmed: [],
          },
        }),
      ),
    ).toMatch(/already recorded by the installer/);
  });

  it('refuses a value that could break the file it is rendered into', () => {
    for (const value of ['a b', 'x"y', '$(id)', '', 'a'.repeat(254)]) {
      expect(confirmRefusal('FLUI_BASE_DOMAIN', value, ctx())).toMatch(
        /1 to 253 characters/,
      );
    }
  });
});

describe('seenFor', () => {
  it('lists what the cluster shows for each name, without blanks or repeats', () => {
    expect(seenFor(['A', 'B'], { A: ['', 'x', 'x', 'y'], C: ['z'] })).toEqual({
      A: ['x', 'y'],
      B: [],
    });
  });
});
