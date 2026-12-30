jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});

jest.mock('../lib/vault/require-vault', () => ({
  requireOpenVault: jest.fn(),
}));

import { CliClustersService } from './cli-clusters.service';
import { CloudProvider } from 'src/modules/providers/enums/cloud-provider.enum';
import type { SshMode } from '../lib/ssh-mode';

function serviceWith(caService: {
  getCaPublicKey: jest.Mock;
}): CliClustersService {
  const repository = {
    create: (input: unknown) => ({ id: 'cluster-1', ...(input as object) }),
    save: jest.fn(async (entity: unknown) => entity),
  };
  return new CliClustersService(
    repository as never,
    repository as never,
    repository as never,
    repository as never,
    {
      encrypt: (value: string) => `sealed:${value}`,
      exportKeyMaterialForBundle: () => ({ keyHex: '00'.repeat(32) }),
    } as never,
    {
      getOrCreateSshKey: async () => ({ publicKey: 'ssh-ed25519 AAAA' }),
    } as never,
    caService as never,
    {} as never,
    {} as never,
    { add: jest.fn() },
  );
}

const create = (service: CliClustersService, sshMode: SshMode) =>
  service.create({
    name: 'control-cluster',
    provider: CloudProvider.HETZNER,
    region: 'nbg1',
    nodeSize: 'cx33',
    workerCount: 0,
    metadata: { isObservabilityCluster: true, sshMode },
  } as never);

const LISTED = 'K3S_AGENT_TOKEN flui-system/flui-secrets/K3S_AGENT_TOKEN\n';

describe('creating a cluster record', () => {
  let release: jest.SpyInstance;
  const ships = (answer: () => Promise<Response>) =>
    release.mockImplementation(answer);

  beforeEach(() => {
    release = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => new Response(LISTED));
  });
  afterEach(() => release.mockRestore());

  it.each([
    [
      'does not list it',
      async () =>
        new Response('# K3S_AGENT_TOKEN\nK3S_TOKEN flui-system/a/K3S_TOKEN\n'),
    ],
    ['has no such list', async () => new Response('404', { status: 404 })],
    [
      'could not be read',
      async () => {
        throw new Error('offline');
      },
    ],
  ])(
    'gives it no token for workers when the release it installs %s',
    async (_why, answer) => {
      ships(answer);
      const { cluster } = await create(
        serviceWith({ getCaPublicKey: jest.fn() }),
        'ephemeral-key',
      );
      expect(cluster.k3sAgentTokenEncrypted).toBeNull();
    },
  );

  it('asks the release this installation downloads', async () => {
    const before = process.env.BOOTSTRAP_SCRIPTS_URL;
    process.env.BOOTSTRAP_SCRIPTS_URL =
      'https://example.com/bootstrap-scripts/abc1234/scripts';
    try {
      await create(serviceWith({ getCaPublicKey: jest.fn() }), 'ephemeral-key');
    } finally {
      if (before === undefined) delete process.env.BOOTSTRAP_SCRIPTS_URL;
      else process.env.BOOTSTRAP_SCRIPTS_URL = before;
    }
    expect(release.mock.calls.map((c) => c[0])).toEqual([
      'https://example.com/bootstrap-scripts/abc1234/manifests/SECRETS',
    ]);
  });

  it('gives it a token for workers that is not the one that adds servers', async () => {
    const { cluster } = await create(
      serviceWith({ getCaPublicKey: jest.fn() }),
      'ephemeral-key',
    );

    expect(cluster.k3sAgentTokenEncrypted).toMatch(/^sealed:.{40,}/);
    expect(cluster.k3sAgentTokenEncrypted).not.toBe(cluster.k3sTokenEncrypted);
  });

  /**
   * The CA getter creates one as a side effect. A cluster built for someone
   * else must leave no CA behind on the machine that built it.
   */
  it('creates no certificate authority in ephemeral-key mode', async () => {
    const caService = { getCaPublicKey: jest.fn() };

    const { cluster } = await create(serviceWith(caService), 'ephemeral-key');

    expect(caService.getCaPublicKey).not.toHaveBeenCalled();
    expect((cluster.metadata as { caPublicKey?: string }).caPublicKey).toBe('');
  });

  it('enrols this machine’s certificate authority in ca mode', async () => {
    const caService = {
      getCaPublicKey: jest.fn(async () => 'ssh-ed25519 CA'),
    };

    const { cluster } = await create(serviceWith(caService), 'ca');

    expect(caService.getCaPublicKey).toHaveBeenCalled();
    expect((cluster.metadata as { caPublicKey?: string }).caPublicKey).toBe(
      'ssh-ed25519 CA',
    );
  });
});
