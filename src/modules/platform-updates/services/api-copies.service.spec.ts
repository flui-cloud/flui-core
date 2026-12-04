jest.mock('@kubernetes/client-node', () => ({}));

import { ApiCopiesService } from './api-copies.service';

const pod = (name: string, image: string) => ({
  metadata: { name },
  spec: { containers: [{ image }] },
});

function build(pods: unknown[] | Error) {
  const kubernetes = {
    listResources: jest.fn(() =>
      pods instanceof Error ? Promise.reject(pods) : Promise.resolve(pods),
    ),
  };
  const masters = {
    controlMaster: jest.fn().mockResolvedValue({ kubeconfig: 'kc' }),
  };
  return {
    service: new ApiCopiesService(kubernetes as never, masters as never),
    kubernetes,
  };
}

describe('ApiCopiesService', () => {
  const before = process.env.HOSTNAME;
  beforeEach(() => {
    process.env.HOSTNAME = 'flui-api-new-1';
  });
  afterAll(() => {
    process.env.HOSTNAME = before;
  });

  it('counts the API pods on another image, the ones shutting down included', async () => {
    const { service, kubernetes } = build([
      pod('flui-api-new-1', 'ghcr.io/flui-cloud/core:0.16.0-rc.8'),
      pod('flui-api-old-1', 'ghcr.io/flui-cloud/core:0.16.0-rc.7'),
      pod('flui-api-old-2', 'ghcr.io/flui-cloud/core:0.16.0-rc.7'),
    ]);
    expect(await service.otherVersions()).toBe(2);
    expect(kubernetes.listResources).toHaveBeenCalledWith(
      'kc',
      'Pod',
      'flui-system',
      'app=flui-api',
    );
  });

  it('is alone once only copies of its own image are left', async () => {
    const { service } = build([
      pod('flui-api-new-1', 'ghcr.io/flui-cloud/core:0.16.0-rc.8'),
      pod('flui-api-new-2', 'ghcr.io/flui-cloud/core:0.16.0-rc.8'),
    ]);
    expect(await service.otherVersions()).toBe(0);
  });

  it('cannot tell without its own pod or without the cluster', async () => {
    expect(
      await build([
        pod('other', 'ghcr.io/flui-cloud/core:0.16.0-rc.7'),
      ]).service.otherVersions(),
    ).toBeNull();
    expect(
      await build(new Error('connect ETIMEDOUT')).service.otherVersions(),
    ).toBeNull();
  });
});
