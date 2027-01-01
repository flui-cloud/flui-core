import { ClusterNamesService, rolledOut } from './cluster-names.service';

jest.mock('@kubernetes/client-node', () => ({}));

const PUBLIC = '9.9.9.10:53,1.1.1.1:53';
const args = (servers: string) => [
  '--v=2',
  `--dns01-recursive-nameservers=${servers}`,
  '--dns01-recursive-nameservers-only',
  `--acme-http01-solver-nameservers=${servers}`,
];

function setup(kube: Record<string, jest.Mock>) {
  const fake = {
    mergePatchObject: jest.fn(),
    patchDeploymentContainerArgs: jest.fn(),
    ...kube,
  };
  return { fake, service: new ClusterNamesService(fake as never) };
}

const certificates = (now: string[]) => ({
  spec: { template: { spec: { containers: [{ name: 'c', args: now }] } } },
});

describe('the part of a change that applications see', () => {
  it('replaces the DNS of the cluster with a copy always answering', async () => {
    const { fake, service } = setup({
      getResource: jest.fn().mockResolvedValue({
        metadata: { generation: 2 },
        spec: { replicas: 1 },
        status: {
          observedGeneration: 2,
          replicas: 1,
          updatedReplicas: 1,
          availableReplicas: 1,
        },
      }),
    });
    await service.restart('kc');
    const sent = fake.mergePatchObject.mock.calls[0][1];
    expect(sent.metadata).toEqual({
      name: 'coredns',
      namespace: 'kube-system',
    });
    expect(sent.spec.strategy.rollingUpdate).toEqual({
      maxUnavailable: 0,
      maxSurge: 1,
    });
  });

  it.each([
    ['not seen yet', 1, 1, 1, 1, false],
    ['an old copy still there', 2, 2, 1, 1, false],
    ['the new copy not answering', 2, 1, 1, 0, false],
    ['done', 2, 1, 1, 1, true],
  ])(
    'waits for it: %s',
    (_, observedGeneration, replicas, updatedReplicas, availableReplicas, is) =>
      expect(
        rolledOut({
          metadata: { generation: 2 },
          spec: { replicas: 1 },
          status: {
            observedGeneration,
            replicas,
            updatedReplicas,
            availableReplicas,
          },
        } as never),
      ).toBe(is),
  );

  it('asks for every name it is given', async () => {
    const runImageOnNode = jest.fn().mockResolvedValue('FOUND');
    const { service } = setup({ runImageOnNode });
    expect(
      await service.found('kc', 'one', ['ghcr.io', 'app.example.com']),
    ).toBe(true);
    expect(runImageOnNode.mock.calls[0][2].command[2]).toContain(
      'for one in ghcr.io app.example.com;',
    );
  });

  it('takes names as missing when the server cannot be asked', async () => {
    const { service } = setup({
      runImageOnNode: jest.fn().mockRejectedValue(new Error('gone')),
    });
    expect(await service.found('kc', 'one')).toBe(false);
  });

  it('checks certificates through the chosen ones', async () => {
    const { fake, service } = setup({
      getResource: jest.fn().mockResolvedValue(certificates(args(PUBLIC))),
    });
    const company = { source: 'addresses' as const, servers: ['10.0.0.2'] };
    expect(await service.followWithCertificates('kc', company)).toBe(true);
    expect(fake.patchDeploymentContainerArgs).toHaveBeenCalledWith(
      'kc',
      'cert-manager',
      'cert-manager',
      'c',
      args('10.0.0.2:53'),
    );
    expect(
      await service.followWithCertificates('kc', { source: 'provider' }),
    ).toBe(true);
    expect(fake.patchDeploymentContainerArgs.mock.calls[1][4]).toEqual([
      '--v=2',
    ]);
  });

  it('leaves certificates alone when they follow already, or there are none', async () => {
    const same = {
      source: 'addresses' as const,
      servers: ['9.9.9.10', '1.1.1.1'],
    };
    const following = setup({
      getResource: jest.fn().mockResolvedValue(certificates(args(PUBLIC))),
    });
    expect(await following.service.followWithCertificates('kc', same)).toBe(
      false,
    );
    const none = setup({ getResource: jest.fn().mockResolvedValue(null) });
    expect(await none.service.followWithCertificates('kc', same)).toBe(false);
    expect(none.fake.patchDeploymentContainerArgs).not.toHaveBeenCalled();
  });
});
