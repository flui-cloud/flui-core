jest.mock('@kubernetes/client-node', () => ({}));

import { RegistryReadyProbe } from './registry.outcome';

it.each([
  [{ mode: 'flui', ready: true, detail: null }, 'succeeded'],
  [{ mode: 'flui', ready: false, detail: null }, 'waiting'],
  [{ mode: 'ghcr', ready: null, detail: null }, 'failed'],
])('the registry as %j is %s', async (status, state) => {
  const probe = new RegistryReadyProbe({ status: async () => status } as never);
  await expect(probe.look()).resolves.toMatchObject({ state });
});
