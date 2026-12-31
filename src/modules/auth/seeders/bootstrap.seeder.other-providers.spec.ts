jest.mock('@kubernetes/client-node', () => ({}));

import { BootstrapSeeder } from './bootstrap.seeder';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';

function seederWith(env: Record<string, string>) {
  const saved: Array<{ provider: string; purpose?: string }> = [];
  const seeder = Object.create(BootstrapSeeder.prototype) as any;
  seeder.logger = { log: jest.fn(), debug: jest.fn(), warn: jest.fn() };
  seeder.apiTokenRepo = {
    findOne: jest.fn(async () => null),
    save: jest.fn(async (row: { provider: string }) => saved.push(row)),
  };
  seeder.keyStorage = { encryptKeyToString: (v: string) => `enc(${v})` };
  const fromEnv = (key: string) => (e: NodeJS.ProcessEnv) =>
    e[key] ? { credentialType: 'api_key', token: e[key], label: key } : null;
  seeder.bootstrapSeeders = [
    {
      provider: CloudProvider.HETZNER,
      service: { buildCredentials: fromEnv('PROVIDER_HETZNER_API_KEY') },
    },
    {
      provider: CloudProvider.SCALEWAY,
      service: { buildCredentials: fromEnv('PROVIDER_SCALEWAY_SECRET_KEY') },
    },
  ];
  const before = { ...process.env };
  Object.assign(process.env, env);
  return {
    saved,
    run: async (primary: CloudProvider) => {
      try {
        await seeder.seedOtherProviderTokens(primary);
      } finally {
        process.env = before;
      }
    },
  };
}

describe('a second provider handed over at install', () => {
  it('has its key kept, beside the provider of the servers', async () => {
    const { saved, run } = seederWith({ PROVIDER_HETZNER_API_KEY: 'h' });
    await run(CloudProvider.SCALEWAY);
    expect(saved).toEqual([
      expect.objectContaining({
        provider: CloudProvider.HETZNER,
        purpose: 'dns',
      }),
    ]);
  });

  it('is not seeded twice as the provider of the servers', async () => {
    const { saved, run } = seederWith({ PROVIDER_HETZNER_API_KEY: 'h' });
    await run(CloudProvider.HETZNER);
    expect(saved).toEqual([]);
  });

  it('leaves nothing behind when no other key was handed over', async () => {
    const { saved, run } = seederWith({});
    await run(CloudProvider.HETZNER);
    expect(saved).toEqual([]);
  });
});
