import { AcmeResolversService } from './acme-resolvers.service';

jest.mock('@kubernetes/client-node', () => ({}));

const PUBLIC = '9.9.9.10:53,1.1.1.1:53';
const pinnedTo = (servers: string) => [
  `--dns01-recursive-nameservers=${servers}`,
  '--dns01-recursive-nameservers-only',
  `--acme-http01-solver-nameservers=${servers}`,
];

function on(args: string[]) {
  const patch = jest.fn();
  const service = new AcmeResolversService({
    getResource: jest.fn().mockResolvedValue({
      spec: { template: { spec: { containers: [{ name: 'c', args }] } } },
    }),
    patchDeploymentContainerArgs: patch,
  } as never);
  return { service, sent: () => patch.mock.calls.map((call) => call[4]) };
}

describe('how names are checked for certificates', () => {
  it('follows the name servers of the cluster', async () => {
    const { service, sent } = on([]);
    const choice = { source: 'addresses' as const, servers: ['10.0.0.2'] };
    expect(await service.ensure('a', 'kc', { choice })).toBe(true);
    expect(sent()).toEqual([pinnedTo('10.0.0.2:53')]);
  });

  it("adds nothing where the provider's own were chosen", async () => {
    const { service, sent } = on([]);
    await service.ensure('a', 'kc', { choice: { source: 'provider' } });
    expect(sent()).toEqual([]);
  });

  it('keeps the public ones a cluster already has', async () => {
    const { service, sent } = on(pinnedTo('1.1.1.1:53,8.8.8.8:53'));
    await service.ensure('a', 'kc');
    await service.ensure('a', 'kc', { force: true });
    expect(sent()).toEqual([]);
  });

  it('puts public ones when a person asks, whatever the cluster uses', async () => {
    const { service, sent } = on(pinnedTo('10.0.0.2:53'));
    expect(await service.ensure('a', 'kc', { force: true })).toBe(true);
    expect(sent()).toEqual([pinnedTo(PUBLIC)]);
  });
});
