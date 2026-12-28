jest.mock('@kubernetes/client-node', () => ({}));

import { DEVICE_SETUP_PATH } from '../../account/device-setup/device-setup.service';
import {
  DEVICE_PAGE_PATH,
  DEVICE_PAGE_PRIORITY,
  devicePageRoute,
} from '../utils/device-page-route.core';
import { DevicePageRouteService } from './device-page-route.service';

function build(hosts: string[], existing: unknown = null) {
  const kubernetes = {
    getResource: jest.fn(async () => existing),
    applyManifest: jest.fn(async (_k: string, _m: string) => []),
  };
  const console = {
    resolveTarget: jest.fn(async () => ({ kubeconfig: 'kc', hosts })),
  };
  const service = new DevicePageRouteService(
    console as never,
    kubernetes as never,
  );
  return { service, kubernetes, console };
}

describe('DevicePageRouteService', () => {
  const HOSTS = ['auth.203-0-113-10.nip.io', 'auth.example.com'];

  it('answers on the page the API really serves', () => {
    expect(DEVICE_PAGE_PATH).toBe(DEVICE_SETUP_PATH);
  });

  it('puts only that page at every sign-in name, over TLS, ahead of the provider', async () => {
    const { service, kubernetes } = build(HOSTS);
    await service.reconcile();
    const route = JSON.parse(kubernetes.applyManifest.mock.calls[0][1]);
    expect(route.metadata.namespace).toBe('flui-system');
    expect(route.spec.entryPoints).toEqual(['websecure']);
    expect(route.spec.routes).toEqual([
      {
        match:
          '(Host(`auth.203-0-113-10.nip.io`) || Host(`auth.example.com`)) && PathPrefix(`/api/v1/device-setup`)',
        kind: 'Rule',
        priority: DEVICE_PAGE_PRIORITY,
        services: [{ name: 'flui-api', port: 3000 }],
      },
    ]);
  });

  it('writes nothing while the route is in place, and again when a name is added', async () => {
    const same = build(HOSTS, devicePageRoute(HOSTS));
    await same.service.reconcile();
    expect(same.kubernetes.applyManifest).not.toHaveBeenCalled();

    const moved = build(HOSTS, { body: devicePageRoute([HOSTS[0]]) });
    await moved.service.reconcile();
    expect(moved.kubernetes.applyManifest).toHaveBeenCalledTimes(1);
  });

  it('does nothing without an identity provider, and survives a cluster that is away', async () => {
    const none = build([]);
    await none.service.reconcile();
    expect(none.kubernetes.getResource).not.toHaveBeenCalled();

    const away = build(HOSTS);
    away.console.resolveTarget.mockRejectedValue(new Error('refused'));
    await expect(away.service.reconcile()).resolves.toBeUndefined();
    expect(away.kubernetes.applyManifest).not.toHaveBeenCalled();
  });
});
