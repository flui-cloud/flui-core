jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { GatewayService } from './gateway.service';

describe('GatewayService sign-in on a route', () => {
  const endpoint = {
    id: 'e1',
    applicationId: 'a1',
    fqdn: 'app.example.com',
    gatewayConfig: null,
    cluster: { id: 'c2', name: 'workload-1', clusterType: 'workload' },
  };
  const make = (address: string | undefined, app: object = { id: 'a1' }) => {
    const appEndpointService = {
      getEndpoint: jest.fn(async () => endpoint),
      updateGatewayConfig: jest.fn(async (_id: string, config: unknown) => ({
        ...endpoint,
        gatewayConfig: config,
      })),
    };
    const reconciliation = {
      resolveGatewayForwardAuthAddress: jest.fn(async () => address),
      syncEndpoint: jest.fn(async () => ({})),
      reconcile: jest.fn(async () => undefined),
    };
    const service = new GatewayService(
      { findById: jest.fn(async () => app) } as any,
      appEndpointService as any,
      reconciliation as any,
      { normalizePath: (p: string | undefined) => p ?? '/' } as any,
      {} as any,
      {} as any,
    );
    return { service, appEndpointService };
  };

  it('refuses before saving when the cluster has nothing to check the sign-in with', async () => {
    const { service, appEndpointService } = make(undefined);
    await expect(
      service.setPolicy('a1', 'e1', { auth: { sso: true } } as any),
    ).rejects.toMatchObject({
      response: { code: 'SIGN_IN_CHECK_UNAVAILABLE' },
    });
    expect(appEndpointService.updateGatewayConfig).not.toHaveBeenCalled();
  });

  it('saves it when the cluster can check the sign-in', async () => {
    const { service, appEndpointService } = make(
      'http://flui-authz.flui-system.svc.cluster.local/gateway/e1',
    );
    await service.setPolicy('a1', 'e1', { auth: { sso: true } } as any);
    expect(appEndpointService.updateGatewayConfig).toHaveBeenCalled();
  });

  it('leaves the addresses of a temporary instance to Flui, but for its limits', async () => {
    const { service, appEndpointService } = make('http://relay', {
      id: 'a1',
      name: 'web',
      stackInstanceId: 'i-1',
    });
    for (const change of [
      () => service.setPolicy('a1', 'e1', { auth: null } as any),
      () => service.setPolicy('a1', 'e1', { path: '/x' } as any),
      () => service.addRoute('a1', { host: 'open.example.com' } as any),
      () => service.removeRoute('a1', 'e1'),
    ]) {
      await expect(change()).rejects.toMatchObject({
        response: { code: 'IN_TEMPORARY_INSTANCE' },
      });
    }
    expect(appEndpointService.updateGatewayConfig).not.toHaveBeenCalled();
    await service.setPolicy('a1', 'e1', { rateLimit: { average: 5 } } as any);
    expect(appEndpointService.updateGatewayConfig).toHaveBeenCalledTimes(1);
  });
});
