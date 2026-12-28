jest.mock('@kubernetes/client-node', () => ({}));

import { publicResolversSet, wildcardPublished } from './dns.outcome';
import { IssuerReadyProbe } from './issuer.outcome';

describe('a wildcard address', () => {
  it.each([
    ['published', 'succeeded'],
    ['foreign', 'failed'],
    ['unavailable', 'failed'],
    ['absent', 'failed'],
    ['unknown', 'uncertain'],
  ])('%s', (status, state) => {
    expect(wildcardPublished({ status, fqdn: '*.a.example.com' }).state).toBe(
      state,
    );
  });

  it('says where another one points', () => {
    expect(
      wildcardPublished({
        status: 'foreign',
        fqdn: '*.a.example.com',
        actualValue: '203.0.113.9',
      }).says,
    ).toBe(
      'Nothing was changed: *.a.example.com already points somewhere else (203.0.113.9).',
    );
  });
});

it('tells public name servers in place from not in place and not read', () => {
  expect(publicResolversSet({ pinned: true, changed: true }).state).toBe(
    'succeeded',
  );
  expect(publicResolversSet({ pinned: false }).state).toBe('failed');
  expect(publicResolversSet(null).state).toBe('uncertain');
});

describe('the certificate provider', () => {
  const issuer = (
    name: string,
    ready: boolean,
    message: string | null = null,
  ) => ({ name, ready, message });
  const look = (issuers: object[], secondsAgo = 60) =>
    new IssuerReadyProbe({ getIssuers: async () => issuers } as never).look({
      args: { params: { clusterId: 'c', type: 'http' }, query: {}, body: null },
      result: null,
      since: new Date(Date.now() - secondsAgo * 1000),
      commandId: 'command-1',
    });
  const both = [
    issuer('letsencrypt-staging', true),
    issuer('letsencrypt-production', true),
  ];

  it('accepted both of the kind that was asked', async () => {
    const wildcard = issuer('letsencrypt-staging-wildcard', false);
    await expect(look([...both, wildcard])).resolves.toMatchObject({
      state: 'succeeded',
    });
  });

  it('is waited for while one is missing or refused', async () => {
    await expect(look([both[0]])).resolves.toMatchObject({ state: 'waiting' });
    await expect(
      look([both[0], issuer('letsencrypt-production', false, 'bad email')]),
    ).resolves.toMatchObject({
      state: 'waiting',
      says: expect.stringContaining('bad email'),
    });
  });

  it('is not believed in the first seconds, when it still shows the answer of before', async () => {
    await expect(look(both, 1)).resolves.toMatchObject({ state: 'waiting' });
  });
});
