const list = jest.fn();

jest.mock('@kubernetes/client-node', () => ({
  KubernetesObjectApi: { makeApiClient: () => ({ list }) },
  KubeConfig: class {},
}));

import { KubernetesService } from './kubernetes.service';

describe('a listing that must not take a failure for nothing', () => {
  let service: KubernetesService;

  beforeEach(() => {
    list.mockReset();
    service = new KubernetesService();
    (service as any).objectApi = () => ({ list });
  });

  const read = () =>
    service.listResourcesOrThrow('kc', 'Deployment', 'flui-app-id=a', 'p-web');

  it('answers with what is there', async () => {
    list.mockResolvedValue({ items: [{ metadata: { name: 'web' } }] });
    expect(await read()).toHaveLength(1);
  });

  it.each([
    new Error('connect ECONNREFUSED'),
    Object.assign(new Error('forbidden'), { code: 403 }),
    Object.assign(new Error('unavailable'), { code: 503 }),
  ])('throws when the cluster could not be read (%s)', async (error) => {
    list.mockRejectedValue(error);
    await expect(read()).rejects.toThrow(error.message);
  });

  it('counts a kind the cluster does not serve as nothing', async () => {
    list.mockRejectedValue(
      new Error('Unrecognized API version and kind: traefik.io/v1alpha1 X'),
    );
    expect(await read()).toEqual([]);
  });

  it('leaves the lenient listing as it was', async () => {
    list.mockRejectedValue(new Error('connect ECONNREFUSED'));
    expect(
      await service.listResourcesByLabel('kc', 'Deployment', 'p-web', 'a=b'),
    ).toEqual([]);
  });
});
