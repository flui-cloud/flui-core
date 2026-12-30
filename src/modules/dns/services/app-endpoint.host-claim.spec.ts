jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { AppEndpointService } from './app-endpoint.service';
import { AppEndpointController } from '../controllers/app-endpoint.controller';

const permanent = {
  id: 'perm',
  name: 'shop',
  projectId: 'p',
  k8sNamespace: 'flui-p',
  stackInstanceId: null,
};
const temporary = {
  id: 'temp',
  clusterId: 'c',
  name: 'web',
  projectId: 'p',
  k8sNamespace: 'flui-i-x1',
  stackInstanceId: 'i-1',
};
const cluster = { id: 'c', name: 'c' };

function build(rows: Array<Record<string, unknown>>, app: object = temporary) {
  const save = jest.fn(async (row: object) => row);
  const guard = { assertClaimable: jest.fn(async () => undefined) };
  const service = new AppEndpointService(
    {
      find: async ({ where }: { where: { fqdn: string } }) =>
        rows.filter((r) => r.fqdn === where.fqdn),
      findOne: async ({ where }: { where: { id?: string; fqdn?: string } }) => {
        const row = rows.find((r) =>
          where.id ? r.id === where.id : r.fqdn === where.fqdn,
        );
        return row ? { ...row } : null;
      },
      save,
    } as never,
    { findOne: async () => cluster } as never,
    {} as never,
    { findOne: async () => app } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    guard as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, save, guard };
}

const mine = {
  id: 'e2',
  clusterId: 'c',
  applicationId: 'temp',
  application: temporary,
  k8sNamespace: 'flui-i-x1',
  fqdn: 'web.acme.com',
  routePath: '/',
};
const theirs = {
  id: 'e1',
  clusterId: 'c',
  applicationId: 'perm',
  application: permanent,
  k8sNamespace: 'flui-p',
  fqdn: 'shop.acme.com',
  routePath: '/',
};

describe('changing the name of an address', () => {
  const rename = async (
    setup: ReturnType<typeof build>,
    fqdn: string,
    stackInstanceId: string | null = null,
  ): Promise<{ removed: jest.Mock; done: Promise<unknown> }> => {
    const removed = jest.fn(async () => undefined);
    const controller = new AppEndpointController(
      setup.service,
      {
        deleteEndpointResources: removed,
        reconcile: async () => ({}),
      } as never,
      {} as never,
      { assertCan: async () => undefined } as never,
      { findById: async () => ({ ...temporary, stackInstanceId }) } as never,
      {} as never,
    );
    Object.assign(setup.service, {
      clearDnsRecord: async () => undefined,
      markDrift: async () => undefined,
      toResponseDto: (row: object) => row,
    });
    const done = controller.updateEndpoint('e2', { fqdn }, {
      user: { userId: 'u', isAdmin: true },
    } as never);
    return { removed, done };
  };

  it('asks for the new name what creating an address asks', async () => {
    const setup = build([mine, theirs]);
    setup.guard.assertClaimable.mockRejectedValue(
      new Error('served elsewhere'),
    );
    const { removed, done } = await rename(setup, 'Dashboard.acme.com');
    await expect(done).rejects.toThrow('served elsewhere');
    expect(setup.guard.assertClaimable).toHaveBeenCalledWith(
      cluster,
      'flui-i-x1',
      'dashboard.acme.com',
    );
    expect(removed).not.toHaveBeenCalled();
    expect(setup.save).not.toHaveBeenCalled();
  });

  it('takes a free name', async () => {
    const setup = build([mine]);
    const { removed, done } = await rename(setup, 'new.acme.com');
    await done;
    expect(removed).toHaveBeenCalledTimes(1);
    expect(setup.save).toHaveBeenCalledWith(
      expect.objectContaining({ fqdn: 'new.acme.com' }),
    );
  });

  it('is not for the address of a temporary instance', async () => {
    const setup = build([mine]);
    const { removed, done } = await rename(setup, 'new.acme.com', 'i-1');
    await expect(done).rejects.toThrow('Flui gives it its addresses');
    expect(removed).not.toHaveBeenCalled();
    expect(setup.save).not.toHaveBeenCalled();
  });

  it('never takes a name another address has', async () => {
    const setup = build([mine, theirs]);
    const { removed, done } = await rename(setup, 'shop.acme.com');
    await expect(done).rejects.toThrow('already used');
    expect(removed).not.toHaveBeenCalled();
  });
});

describe('a new address by hand', () => {
  it('is refused for an application of a temporary instance, public or internal', async () => {
    const { service, save } = build([]);
    for (const endpointType of ['public', 'internal']) {
      await expect(
        service.createEndpoint('c', {
          applicationId: 'temp',
          fqdn: 'open.acme.com',
          endpointType,
        } as never),
      ).rejects.toThrow('always behind a sign-in');
    }
    await expect(
      service.createInternalEndpoint(temporary as never),
    ).rejects.toThrow('always behind a sign-in');
    expect(save).not.toHaveBeenCalled();
  });
});

describe('changing the path of a route', () => {
  const shared = (application: object) => [
    { ...mine, fqdn: 'shop.acme.com', routePath: '/web', application },
    theirs,
  ];

  it('is refused on a host a temporary instance shares with what is outside it', async () => {
    const { service, save } = build(shared(temporary));
    await expect(
      service.updateGatewayConfig('e2', { path: '/login' }),
    ).rejects.toThrow('temporary instance');
    expect(save).not.toHaveBeenCalled();
  });

  it('is as it was between permanent applications', async () => {
    const { service, save } = build(shared({ ...permanent, id: 'api' }));
    await service.updateGatewayConfig('e2', { path: '/v2' });
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('leaves the policies of a route that keeps its path', async () => {
    const { service, save } = build(shared(temporary));
    await service.updateGatewayConfig('e2', { path: '/web' });
    expect(save).toHaveBeenCalledTimes(1);
  });
});
