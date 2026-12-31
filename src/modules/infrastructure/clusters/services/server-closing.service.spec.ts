jest.mock('@kubernetes/client-node', () => ({}));

import { ServerClosingService } from './server-closing.service';

function setup(options: { cuts: boolean; apply?: () => Promise<void> }) {
  const calls: string[] = [];
  const kubernetes = {
    applyManifest: jest.fn(async () => {
      calls.push('asked');
      await options.apply?.();
    }),
  };
  const provider = {
    stopCutsPower: options.cuts,
    powerOffServer: jest.fn(async (id: string) => {
      calls.push(`off ${id}`);
    }),
  };
  const service = new ServerClosingService(
    kubernetes as never,
    { decrypt: (x: string) => `open ${x}` } as never,
  );
  const there = [true, true, false, false];
  jest
    .spyOn(service as any, 'isThere')
    .mockImplementation(async () => there.shift());
  jest.spyOn(service as any, 'wait').mockResolvedValue(undefined);
  const powerOff = (cluster: object = { kubeconfigEncrypted: 'k' }) =>
    service.powerOff(
      provider as never,
      cluster as never,
      {
        serverName: 'w1',
        providerResourceId: 'i-1',
        ipAddress: '203.0.113.9',
      } as never,
    );
  return { calls, kubernetes, powerOff, there };
}

describe('turning a server off', () => {
  it('has the system close before a provider that cuts the power', async () => {
    const t = setup({ cuts: true });
    await t.powerOff();
    expect(t.calls).toEqual(['asked', 'off i-1']);
    expect(t.there).toEqual([]);
    expect(t.kubernetes.applyManifest).toHaveBeenCalledWith(
      'open k',
      expect.stringContaining('"kubernetes.io/hostname":"w1"'),
    );
  });

  it('leaves it to a provider that closes the system itself', async () => {
    const t = setup({ cuts: false });
    await t.powerOff();
    expect(t.calls).toEqual(['off i-1']);
  });

  it('still turns it off when the cluster cannot be asked', async () => {
    const t = setup({
      cuts: true,
      apply: () => Promise.reject(new Error('unreachable')),
    });
    await t.powerOff();
    expect(t.calls).toEqual(['asked', 'off i-1']);
  });

  it('turns off a cluster Flui cannot reach yet', async () => {
    const t = setup({ cuts: true });
    await t.powerOff({ kubeconfigEncrypted: null });
    expect(t.calls).toEqual(['off i-1']);
  });
});
