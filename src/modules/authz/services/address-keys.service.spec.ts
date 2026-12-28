jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AddressKeysService } from './address-keys.service';

const expiresAt = new Date(Date.now() + 24 * 3_600_000);
const until = new Date(Date.now() + 8 * 3_600_000);
const user = { userId: 'u1' } as never;

const make = (state = 'ready') => {
  const endpoints = {
    find: jest.fn(async (_: unknown) => [
      {
        id: 'e1',
        fqdn: 'web-1.example.com',
        routePath: '/',
        application: { id: 'a1', componentName: 'web', slug: 'web-k3x9q2' },
      },
      {
        id: 'e2',
        fqdn: 'web-1.example.com',
        routePath: '/api',
        application: { id: 'a2', componentName: 'api', slug: 'api-k3x9q2' },
      },
    ]),
  };
  const instances = {
    get: jest.fn(async () => ({ instance: { id: 'i1', state, expiresAt } })),
  };
  const signIn = {
    addressKey: jest.fn(async (_: unknown, id: string) => ({
      cookie: `c-${id}`,
      until,
    })),
  };
  const authz = { assertAgentMay: jest.fn(async (_: string) => undefined) };
  const service = new AddressKeysService(
    endpoints as never,
    instances as never,
    signIn as never,
    authz as never,
  );
  return { service, endpoints, instances, signIn, authz };
};

describe('AddressKeysService', () => {
  it('gives one for each address, until the end of the instance at most', async () => {
    const { service, signIn, endpoints } = make();
    expect(await service.of(user, 'p1', 'i1', { keyId: 'k1' })).toEqual({
      keys: [
        {
          component: 'web',
          url: 'https://web-1.example.com',
          cookie: 'c-e1',
          until,
          reason: null,
        },
        {
          component: 'api',
          url: 'https://web-1.example.com/api',
          cookie: 'c-e2',
          until,
          reason: null,
        },
      ],
    });
    expect(signIn.addressKey).toHaveBeenCalledWith(user, 'e1', {
      keyId: 'k1',
      until: expiresAt,
    });
    expect(endpoints.find.mock.calls[0][0]).toMatchObject({
      where: { application: { stackInstanceId: 'i1' } },
    });
  });

  it('says why one cannot be opened and still gives the others', async () => {
    const { service, signIn } = make();
    signIn.addressKey.mockRejectedValueOnce(
      new ForbiddenException('needs the operator role'),
    );
    const { keys } = await service.of(user, 'p1', 'i1');
    expect(keys.map(({ cookie, reason }) => [cookie, reason])).toEqual([
      [null, 'needs the operator role'],
      ['c-e2', null],
    ]);
  });

  it('says that one open to anybody needs none, and still gives those of the others', async () => {
    const { service, instances, endpoints, signIn } = make();
    const settings = { signIn: false };
    instances.get.mockResolvedValue({
      instance: { id: 'i1', state: 'ready', expiresAt, settings },
    } as never);
    const found = await endpoints.find({});
    endpoints.find.mockResolvedValue([
      { ...found[0], gatewayConfig: null },
      { ...found[1], gatewayConfig: { auth: { sso: true } } },
    ] as never);
    const { keys } = await service.of(user, 'p1', 'i1');
    expect(keys.map(({ cookie, reason }) => [cookie, reason])).toEqual([
      [null, 'It is open to anybody: no cookie is needed.'],
      ['c-e2', null],
    ]);
    expect(signIn.addressKey).toHaveBeenCalledTimes(1);
  });

  it('gives nothing for an instance the caller does not see, or that is leaving', async () => {
    const hidden = make();
    hidden.instances.get.mockRejectedValueOnce(new NotFoundException());
    await expect(hidden.service.of(user, 'p2', 'i1')).rejects.toThrow(
      NotFoundException,
    );
    expect(hidden.endpoints.find).not.toHaveBeenCalled();
    const leaving = make('removing');
    expect(await leaving.service.of(user, 'p1', 'i1')).toEqual({ keys: [] });
  });

  it('does not take a failure for a refusal', async () => {
    const { service, signIn } = make();
    signIn.addressKey.mockRejectedValueOnce(new Error('no database'));
    await expect(service.of(user, 'p1', 'i1')).rejects.toThrow('no database');
  });

  it('gives an agent nothing where data of the original is as it is there, and a person what they may open', async () => {
    const { service, signIn, authz } = make();
    authz.assertAgentMay.mockRejectedValueOnce(
      new ForbiddenException('A person can'),
    );
    await expect(
      service.of(user, 'p1', 'i1', { keyId: 'k1', agent: true }),
    ).rejects.toThrow('A person can');
    expect(signIn.addressKey).not.toHaveBeenCalled();
    expect((await service.of(user, 'p1', 'i1')).keys).toHaveLength(2);
    expect(authz.assertAgentMay).toHaveBeenCalledTimes(1);
    const { keys } = await service.of(user, 'p1', 'i1', { agent: true });
    expect(keys).toHaveLength(2);
    expect(signIn.addressKey).toHaveBeenLastCalledWith(
      user,
      'e2',
      expect.objectContaining({ agent: true }),
    );
  });

  it('says so once the instance is past its end', async () => {
    const { service, instances } = make();
    instances.get.mockResolvedValue({
      instance: { id: 'i1', state: 'ready', expiresAt: new Date(0) },
    });
    await expect(service.of(user, 'p1', 'i1')).rejects.toThrow('past its end');
  });
});
