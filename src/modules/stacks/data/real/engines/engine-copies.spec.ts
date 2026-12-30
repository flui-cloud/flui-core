/* eslint-disable sonarjs/misplaced-loop-counter --
   Each round looks again at what the rest of the test changes, and `i` only
   bounds how long. */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { createHmac } from 'node:crypto';
import { StackInstanceState as S } from '../../../core/stack-instance-state.core';
import {
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../../../testing/executor-world';
import { SECRETS, seal, unseal } from '../../../testing/stack-copy-world';
import { engineOf } from '../../step-scripts.core';
import { RealCopyService } from '../real-copy.service';
import { wireRealCopy } from '../../../testing/wire-copies';

const ID = '6062abda-a5aa-4414-ac91-ecd7944c0f8d';
const keyOf = (master: string) =>
  createHmac('sha256', master).update(ID).digest('hex');
const search = (engine: string, master: string) =>
  ({
    id: master,
    slug: 'search',
    imageRef: 'getmeili/meilisearch:v1.59.0',
    labels: { 'flui.cloud/db-engine': engine },
    volumes: [{}],
    env: [{ name: 'MEILI_MASTER_KEY', value: seal(master), secret: true }],
  }) as never;

describe('the keys of a copied Meilisearch', () => {
  const copies = wireRealCopy(
    { execInPod: async () => `${ID}\n` } as never,
    { decrypt: unseal } as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const changed = (engine: string) =>
    copies.keysChanged(
      {} as never,
      search(engine, 'new'),
      search(engine, 'old'),
    );

  it('are known by those of the original', async () => {
    expect([...(await changed('meilisearch'))]).toEqual([
      [keyOf('old'), keyOf('new')],
    ]);
  });

  it('are asked of nothing else', async () => {
    expect((await changed('postgres')).size).toBe(0);
  });
});

describe('an application that had a key of the original', () => {
  const made = async (use: 'source' | 'pending' | 'nothing' | 'value') => {
    const asked = jest
      .spyOn(RealCopyService.prototype, 'keysChanged')
      .mockResolvedValue(new Map([[SECRETS.stripe, 'key-of-the-copy']]));
    try {
      const w = await executorWorld();
      Object.assign(w.instance, {
        realData: {
          by: REQUESTER,
          confirmation: 'Shop',
          at: new Date().toISOString(),
          generation: 1,
          withoutAnonymization: true,
        },
        dataWanted: { again: { generation: 1, from: 'real' } },
      });
      const find = () => w.own().find((a) => a.componentName === 'api');
      for (let i = 0; !find(); i++) {
        if (i > 30) throw new Error('No application was made');
        await w.executor.advance(INSTANCE);
      }
      const api = find();
      const set = {
        source: { value: seal(SECRETS.stripe) },
        pending: { value: '', pending: true },
        nothing: null,
        value: { value: seal('given on purpose') },
      }[use];
      const { pending: _, ...rest } = api.env.find(
        (v) => v.name === 'STRIPE_KEY',
      );
      api.env = [
        ...api.env.filter((v) => v.name !== 'STRIPE_KEY'),
        ...(set ? [{ ...rest, ...set }] : []),
      ] as never;
      expect(await w.drive()).toBe(S.READY);
      const has = w
        .own()
        .find((a) => a.id === api.id)
        .env.find((v) => v.name === 'STRIPE_KEY');
      expect(has.pending).toBeUndefined();
      return unseal(has.value);
    } finally {
      asked.mockRestore();
    }
  };

  it.each(['source', 'pending', 'nothing'] as const)(
    'has that of the copy when it starts, with "%s"',
    async (use) => expect(await made(use)).toBe('key-of-the-copy'),
  );

  it('keeps what somebody gave it', async () => {
    expect(await made('value')).toBe('given on purpose');
  });
});

it('knows ClickHouse from the catalog, which declares no engine', () => {
  const of = (labels: Record<string, string>) =>
    engineOf({ labels, imageRef: 'clickhouse/clickhouse-server:26.8' });
  expect(of({ 'flui.cloud/catalog-app': 'clickhouse' })).toBe('clickhouse');
  expect(of({})).toBeNull();
});

it('says so of a ClickHouse whose own protocol has no port', async () => {
  const listResourcesByLabel = jest.fn(async () => []);
  const copies = wireRealCopy(
    { listResourcesByLabel } as never,
    { decrypt: unseal } as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const look = (extraPorts: object[]) =>
    copies.look(
      '',
      {
        labels: { 'flui.cloud/catalog-app': 'clickhouse' },
        volumes: [{}],
        port: 8123,
        extraPorts,
      } as never,
      'store',
      { components: [], installs: [] },
    );
  await expect(look(null)).rejects.toThrow('without port 9000');
  expect(listResourcesByLabel).not.toHaveBeenCalled();
  await expect(look([{ name: 'native', port: 9000 }])).rejects.toThrow(
    'is not running',
  );
});
