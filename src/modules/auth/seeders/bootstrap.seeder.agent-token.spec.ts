jest.mock('@kubernetes/client-node', () => ({}));

import { BootstrapSeeder } from './bootstrap.seeder';

async function seededWith(
  env: Record<string, string>,
  existing: Record<string, unknown> | null = null,
) {
  const save = jest.fn(async (row: Record<string, unknown>) => row);
  const seeder = Object.create(BootstrapSeeder.prototype) as any;
  Object.assign(seeder, {
    logger: { log: jest.fn(), debug: jest.fn(), warn: jest.fn() },
    clusterRepo: { findOne: async () => existing, save },
    encryptionService: { encrypt: (v: string) => `sealed:${v}` },
    ensureMasterNodeRecord: async () => null,
    seedKubeconfig: async () => undefined,
  });
  const before = process.env;
  process.env = {
    CLUSTER_ID: 'c1',
    MASTER_IP: '203.0.113.2',
    K3S_TOKEN: 'server',
    ...env,
  } as NodeJS.ProcessEnv;
  try {
    await seeder.seedCluster(null);
  } finally {
    process.env = before;
  }
  return save.mock.calls[0]?.[0];
}

describe('the token workers join the control cluster with', () => {
  it('is kept when the installation has one', async () => {
    expect(await seededWith({ K3S_AGENT_TOKEN: 'agent' })).toMatchObject({
      k3sTokenEncrypted: 'sealed:server',
      k3sAgentTokenEncrypted: 'sealed:agent',
    });
  });

  it('is absent when the installer never made one, or handed over an empty value', async () => {
    expect((await seededWith({})).k3sAgentTokenEncrypted).toBeNull();
    expect(
      (await seededWith({ K3S_AGENT_TOKEN: '' })).k3sAgentTokenEncrypted,
    ).toBeNull();
  });

  it('is saved on a cluster already recorded without it, and never replaced', async () => {
    const recorded = { id: 'c1', name: 'control', metadata: {} };
    expect(
      await seededWith(
        { K3S_AGENT_TOKEN: 'agent' },
        { ...recorded, k3sAgentTokenEncrypted: null },
      ),
    ).toMatchObject({ k3sAgentTokenEncrypted: 'sealed:agent' });
    expect(
      await seededWith(
        { K3S_AGENT_TOKEN: 'another' },
        { ...recorded, k3sAgentTokenEncrypted: 'sealed:first' },
      ),
    ).toBeUndefined();
    expect(
      await seededWith(
        { K3S_AGENT_TOKEN: '' },
        { ...recorded, k3sAgentTokenEncrypted: null },
      ),
    ).toBeUndefined();
  });
});
