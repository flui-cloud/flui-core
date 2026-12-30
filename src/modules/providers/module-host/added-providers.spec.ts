import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudProvider } from '../enums/cloud-provider.enum';
import { isKnownProvider } from '../core/known-providers';
import { AddedProviders } from './added-providers';
import { Descriptor } from './contract.generated';
import { FileOperationStore } from './file-operation-store';
import { InstalledModule } from './module-library';
import { MemoryOperationStore, OperationStore } from './operation-runner';
import { ProviderModules } from './provider-modules';

const described = (id: string, over: Partial<Descriptor> = {}) =>
  ({
    id,
    name: id,
    version: '0.1.0',
    methods: ['servers.create'],
    connection: {
      fields: [{ key: 'token', required: true, savedAs: 'apiKey' }],
    },
    ...over,
  }) as unknown as Descriptor;

const modulesOf = (
  list: () => Promise<InstalledModule[]>,
  journal: OperationStore = new MemoryOperationStore(),
) =>
  new ProviderModules({
    enabled: [],
    library: { list } as never,
    journal,
    installation: async () => 'installation-a',
  });

const credentials = {
  getActiveApiToken: async () => 'FAKEVULTRKEY0123456789',
} as never;

describe('the providers that come with a module', () => {
  it('leaves out the ones Flui has code for, and the ones whose account it cannot save', async () => {
    const found = await AddedProviders.find(
      modulesOf(async () =>
        [
          described('ovh'),
          described('north'),
          described('north', { version: '0.0.9' }),
          described('south', {
            methods: ['servers.create', 'firewalls.create'],
          } as never),
          described('east', {
            connection: { fields: [{ key: 'json', required: true }] },
          } as never),
        ].map((descriptor) => ({ descriptor, path: '/none' })),
      ),
      { credentials },
    );
    expect(found.providers).toEqual(['north', 'south']);
    expect(found.firewalls.map(({ provider }) => provider)).toEqual(['south']);
    expect(isKnownProvider('north')).toBe(true);
    expect(isKnownProvider('east')).toBe(false);
  });

  it('starts without them when they cannot be read', async () => {
    const found = await AddedProviders.find(
      modulesOf(async () => {
        throw new Error('no such folder');
      }),
      { credentials },
    );
    expect(found.providers).toEqual([]);
    expect(
      (await AddedProviders.find(undefined, { credentials })).cloud,
    ).toEqual([]);
  });
});

/**
 * The real Vultr module and a simulated Vultr. Build them with
 * `scripts/build-fake.sh` in flui-infra and point FLUI_FAKE_MODULE_DIR at them.
 */
const DIR = process.env.FLUI_FAKE_MODULE_DIR ?? '';
const BINARY = join(DIR, 'flui-provider-vultr-hurried');
const live = DIR && existsSync(BINARY) ? describe : describe.skip;

live('Vultr, known only by its module', () => {
  const VULTR = 'vultr' as CloudProvider;
  const clusterId = '80fb99ec-e9f6-46f9-9444-acf67e785e92';
  const name = 'a-shop-with-a-rather-long-name-in-amsterdam';
  const owned = { key: 'managed-by', value: 'flui-cloud' };
  const cluster = [owned, { key: 'flui-cluster-id', value: clusterId }];
  const firewallLabels = [
    ...cluster,
    { key: 'flui-resource-type', value: 'cluster-firewall' },
    { key: 'flui-firewall-id', value: '3191772f-7306-48ea-b522-cc74f261f778' },
  ];
  const nodeLabels = [
    ...cluster,
    { key: 'flui-resource-type', value: 'cluster-node' },
    { key: 'flui-cluster-name', value: name },
    { key: 'flui-node-id', value: '3191772f-7306-48ea-b522-cc74f261f778' },
    { key: 'flui-node-type', value: 'master' },
    { key: 'flui-environment', value: 'production' },
  ];
  const ssh = {
    description: 'ssh',
    direction: 'in' as const,
    protocol: 'tcp' as const,
    port: '22',
    sourceIps: ['198.51.100.7/32'],
  };
  let cloud: ChildProcess;
  let modules: ProviderModules;
  let found: AddedProviders;
  let address: string;
  let folder: string;

  beforeAll(async () => {
    cloud = spawn(join(DIR, 'fakevultr'), {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    address = await new Promise<string>((ready) =>
      cloud.stdout!.once('data', (text) => ready(String(text).trim())),
    );
    const descriptor = JSON.parse(
      execFileSync(BINARY, ['describe']).toString(),
    ) as Descriptor;
    folder = await mkdtemp(join(tmpdir(), 'flui-vultr-'));
    modules = modulesOf(
      async () => [{ descriptor, path: BINARY }],
      new FileOperationStore(join(folder, 'operations'), {
        seal: (text) => text,
        open: (text) => text,
      }),
    );
    found = await AddedProviders.find(modules, {
      credentials,
      settings: { address },
    });
  });

  afterAll(async () => {
    await modules.onModuleDestroy();
    cloud.kill();
    await rm(folder, { recursive: true, force: true });
  });

  it('makes a cluster behind its firewall and leaves nothing afterwards', async () => {
    const provider = found.cloud[0].service;
    const firewall = found.firewallOf(VULTR)!;

    const { firewallId } = await firewall.createFirewall({
      name: `flui-${name}-c1hrux`,
      location: 'ams',
      rules: [ssh],
      labels: firewallLabels,
      applyToLabelSelector: `flui-cluster-id=${clusterId}`,
    });
    const { vnetId } = await provider.createVNet!({
      name: `${name}-network`,
      ipRange: '10.20.0.0/16',
      networkZone: 'ams',
      labels: cluster,
    } as never);
    const key = await provider.createSSHKey!(
      `flui-bootstrap-cluster-${name}-myaabjw2`,
      'ssh-ed25519 AAAAC3Nza',
    );
    const { serverId, attachedVolumes } = await provider.createServer({
      name: `${name}-master`,
      server_type: 'vc2-2c-4gb',
      location: 'ams',
      image: 'ubuntu-24.04',
      firewalls: [firewallId],
      networks: [vnetId],
      ssh_keys: [key.id],
      attachedVolumes: [
        { name: `${name}-flui-shared`, sizeGb: 20, labels: nodeLabels },
      ],
      labels: nodeLabels,
    } as never);

    const [own] = await firewall.listFirewalls({
      labelSelector: `flui-cluster-id=${clusterId}`,
    });
    expect(own).toMatchObject({
      id: firewallId,
      rules: [ssh],
      appliedTo: [{ serverId }],
    });
    expect(await firewall.listFirewalls({ clusterId: 'another' })).toEqual([]);

    await firewall.updateFirewallRules(firewallId, [{ ...ssh, port: '443' }]);
    expect((await firewall.getFirewall(firewallId))?.rules[0].port).toBe('443');

    await firewall.removeFromServers(firewallId, [serverId]);
    await firewall.applyToServers(firewallId, [serverId]);
    expect((await firewall.getFirewall(firewallId))?.appliedTo).toEqual([
      { serverId },
    ]);

    await provider.deleteServer({ server_id: serverId, force: true } as never);
    await firewall.deleteFirewall(firewallId);
    await provider.deleteVNet!(vnetId);
    await provider.deleteVolume!(attachedVolumes![0].volumeId);
    await provider.deleteSSHKey!(key.id);
    expect(await provider.getServerStatus(serverId)).toBe('not-found');
    expect(await firewall.getFirewall(firewallId)).toBeNull();
    expect(await (await fetch(`${address}/_things`)).json()).toEqual([]);
    expect(await provider.listSSHKeys!()).toEqual([]);
  });

  it('says what it can do', () => {
    expect(found.capabilities[0].service.getStaticCapabilities()).toMatchObject(
      {
        vnetRequired: true,
        firewall: { backend: 'managed-api', supportsSshAllowlist: true },
        features: { nodeProvisioning: true },
      },
    );
  });
});
