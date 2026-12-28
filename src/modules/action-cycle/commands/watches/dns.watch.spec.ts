import { watchRoute, watchSanCertificate } from './dns.watch';

const ID = '9f68e8cd-1259-44eb-bcaa-74beeef24ba1';
const SINCE = new Date('2026-12-27T10:00:00Z');
const AFTER = new Date('2026-12-27T10:01:00Z');
const BEFORE = new Date('2026-12-27T09:00:00Z');
const db = (rows: object[]) => ({ query: async () => rows }) as never;
const question = {
  args: { params: { id: 'app', endpointId: ID }, query: {}, body: null },
  result: { id: ID },
  since: SINCE,
  commandId: 'command-1',
};

describe('the rules of an address', () => {
  const route = (over: object) => ({
    status: 'IN_SYNC',
    error: null,
    looked: AFTER,
    fqdn: 'shop.example.com',
    ...over,
  });

  it.each([
    ['applied since', [route({})], 'succeeded'],
    ['applied before the change', [route({ looked: BEFORE })], 'waiting'],
    ['still to apply', [route({ status: 'DRIFT' })], 'waiting'],
    ['refused', [route({ status: 'ERROR', error: 'no' })], 'failed'],
    ['gone', [], 'failed'],
  ])('%s', async (_, rows, state) => {
    expect(await watchRoute(db(rows), question)).toMatchObject({ state });
  });
});

describe('a certificate for several names', () => {
  const certificate = (over: object) => ({
    status: 'issuing',
    error: null,
    looked: null,
    ...over,
  });

  it.each([
    ['ready', [certificate({ status: 'valid' })], 'succeeded'],
    ['on its way', [certificate({})], 'waiting'],
    ['refused', [certificate({ status: 'failed', error: 'x' })], 'failed'],
    ['no longer waited for', [certificate({ looked: AFTER })], 'uncertain'],
    ['gone', [], 'failed'],
  ])('%s', async (_, rows, state) => {
    expect(await watchSanCertificate(db(rows), question)).toMatchObject({
      state,
    });
  });

  it('is not guessed when the answer was lost', async () => {
    expect(
      await watchSanCertificate(db([]), { ...question, result: null }),
    ).toMatchObject({ state: 'uncertain' });
  });
});
