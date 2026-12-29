import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { Server as HttpServer, createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger, NotFoundException } from '@nestjs/common';
import { OvhEc2CredentialsService } from '../implementations/ovh/object-storage/ovh-ec2-credentials.service';
import { CreateServerConfig } from '../interfaces/cloud-provider.interface';
import { Descriptor } from './contract.generated';
import { FileOperationStore } from './file-operation-store';
import { ModuleCapabilities } from './module-capabilities';
import { ModuleCloudProvider } from './module-cloud-provider';
import { ModuleProcess } from './module-process';
import { OperationFailedError } from './operation-runner';
import { ModuleGateway, labelSafe } from './provider-modules';

/**
 * Flui's side of a provider against the real OVHcloud module and a simulated
 * cloud. Build them with `scripts/build-fake.sh` in flui-infra and point
 * FLUI_FAKE_MODULE_DIR at them.
 */
const DIR = process.env.FLUI_FAKE_MODULE_DIR ?? '';
const BINARY = join(DIR, 'flui-provider-ovh-hurried');
const live = DIR && existsSync(BINARY) ? describe : describe.skip;

const PRICES = {
  locale: { currencyCode: 'EUR', taxRate: 20 },
  addons: [
    {
      planCode: 'd2-4.consumption',
      pricings: [{ price: 2060000 }],
      configurations: [{ name: 'region', values: ['GRA11'] }],
      blobs: {
        commercial: { brickSubtype: 'discovery' },
        technical: {
          cpu: { cores: 2 },
          memory: { size: 4 },
          storage: { disks: [{ capacity: 50 }] },
        },
      },
    },
  ],
};

const cipher = { seal: (text: string) => text, open: (text: string) => text };
const cluster = { key: 'flui-cluster-id', value: 'cluster-1' };
const owned = { key: 'managed-by', value: 'flui-cloud' };

live('a provider reached through its module', () => {
  let cloud: ChildProcess;
  let url: string;
  let prices: HttpServer;
  let folder: string;
  let journal: FileOperationStore;
  let account: { accessKey: string; secretKey: string } | undefined;
  let descriptor: Descriptor;
  let processes: ModuleProcess[];

  const gateway = (over: Partial<Descriptor> = {}) => {
    const process = new ModuleProcess({ provider: 'ovh', path: BINARY });
    processes.push(process);
    return new ModuleGateway(
      { ...descriptor, ...over },
      process,
      { journal, installation: async () => 'installation-a' },
      {
        credentials: {
          getActiveAccessKeyPair: async () => {
            if (!account) throw new NotFoundException('No account.');
            return account;
          },
        } as never,
        settings: {
          authUrl: `${url}/v3`,
          priceListUrl: `http://127.0.0.1:${(prices.address() as AddressInfo).port}`,
        },
      },
    );
  };
  const provider = () => new ModuleCloudProvider(gateway());
  const things = async () =>
    (await (await fetch(`${url}/_things`)).json()) as string[];
  const faults = (body: object) =>
    fetch(`${url}/_faults`, { method: 'POST', body: JSON.stringify(body) });
  const network = (on: ModuleCloudProvider) =>
    on.createVNet({
      name: 'flui-net',
      ipRange: '10.0.0.0/16',
      labels: [owned],
      subnets: [{ ipRange: '10.0.1.0/24', networkZone: 'GRA' }],
    });
  const node = (over: Partial<CreateServerConfig> = {}) => ({
    name: 'node-1',
    server_type: 'd2-4',
    image: 'ubuntu-24.04',
    location: 'GRA',
    user_data: '#!/bin/bash\necho hello\n',
    labels: [owned, cluster],
    ...over,
  });

  beforeAll(async () => {
    descriptor = JSON.parse(
      execFileSync(BINARY, ['describe']).toString(),
    ) as Descriptor;
    prices = createServer((_, answer) => answer.end(JSON.stringify(PRICES)));
    await new Promise<void>((up) => prices.listen(0, '127.0.0.1', up));
  });

  afterAll(() => new Promise((down) => prices.close(down)));

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    processes = [];
    account = {
      accessKey: 'user-fake',
      secretKey: 'fake-password-0123456789',
    };
    cloud = spawn(join(DIR, 'fakeopenstack'), {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    url = await new Promise((up) =>
      cloud.stdout?.once('data', (d: Buffer) => up(d.toString().trim())),
    );
    folder = await mkdtemp(join(tmpdir(), 'flui-provider-'));
    journal = new FileOperationStore(join(folder, 'operations'), cipher);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all(processes.map((one) => one.close()));
    cloud.kill('SIGKILL');
    await rm(folder, { recursive: true, force: true });
  });

  it('makes a node with its network, key and volume, and takes it all away', async () => {
    const ovh = provider();
    const vnet = await network(ovh);
    expect(vnet).toMatchObject({
      vnetId: expect.stringMatching(/^GRA11\//),
      ipRange: '10.0.0.0/16',
      subnets: [{ ipRange: '10.0.1.0/24', networkZone: 'GRA11' }],
    });
    const key = await ovh.createSSHKey('flui-key', 'ssh-ed25519 AAAAC3Nza me');
    const config = node({
      ssh_keys: [key.id],
      networks: [vnet.vnetId],
      attachedVolumes: [{ name: 'node-1-shared', sizeGb: 20, labels: [owned] }],
    });
    const made = await ovh.createServer(config);
    expect(made).toMatchObject({
      status: 'running',
      ipAddress: expect.any(String),
      privateIp: expect.stringMatching(/^10\.0\.1\./),
      attachedVolumes: [
        {
          volumeId: expect.stringMatching(/^GRA11\//),
          devicePath: expect.stringMatching(/^\/dev\//),
          sizeGb: 20,
        },
      ],
    });
    expect(made.serverId).not.toContain('/');
    expect(await ovh.hasUnfinishedCreation(config)).toBe(false);

    const [listed] = await ovh.listServersAsDto();
    expect(listed).toMatchObject({
      id: made.serverId,
      name: 'node-1',
      server_type: 'd2-4',
      architecture: 'x86',
      location: 'GRA11',
      status: 'running',
    });
    expect(listed.labels).toEqual(expect.arrayContaining([owned, cluster]));
    const [volume] = await ovh.listFluiManagedVolumes();
    expect(volume).toMatchObject({
      volumeId: made.attachedVolumes![0].volumeId,
      name: 'node-1-shared',
      attachedServerId: made.serverId,
    });

    await ovh.deleteServer({ server_id: made.serverId, force: true } as never);
    expect(await ovh.getServerStatus(made.serverId)).toBe('not-found');
    expect(await ovh.getServerDetailsAsDto(made.serverId)).toBeNull();
    await ovh.detachVolume(volume.volumeId);
    await ovh.deleteVolume(volume.volumeId);
    await ovh.deleteVNet(vnet.vnetId);
    await ovh.deleteSSHKey(key.id);
    expect(await things()).toEqual([]);
    expect(await ovh.listSSHKeys()).toEqual([]);
    expect(await ovh.getVNet(vnet.vnetId)).toBeNull();
  });

  it('makes the same things again after they were deleted', async () => {
    const ovh = provider();
    const before = await network(ovh);
    await ovh.deleteVNet(before.vnetId);
    const after = await network(ovh);
    expect(after.vnetId).not.toBe(before.vnetId);
    await ovh.deleteVNet(after.vnetId);
    const first = await ovh.createServer(node());
    await ovh.deleteServer({ server_id: first.serverId, force: true } as never);
    const second = await ovh.createServer(node());
    expect(second.serverId).not.toBe(first.serverId);
    expect(await things()).toHaveLength(1);
  });

  it('goes on with a node left half way instead of making another', async () => {
    const config = node({
      attachedVolumes: [{ name: 'node-1-shared', sizeGb: 20 }],
    });
    const first = provider();
    await faults({ Ready: 60_000_000_000 });
    const run = processes[0].step.bind(processes[0]);
    // The computer goes off once something was made and written down.
    await new Promise<void>((off) => {
      jest.spyOn(processes[0], 'step').mockImplementation(((
        ...call: Parameters<typeof run>
      ) => {
        const { resources } = call[3] as { resources: unknown[] };
        if (!resources.length) return run(...call);
        off();
        return new Promise(() => undefined);
      }) as never);
      void first.createServer(config);
    });
    const record = await journal.load(
      labelSafe('ovh', 'server/cluster-1/node-1'),
      'servers.create',
    );
    expect(record?.state).toBe('running');
    const second = provider();
    expect(await second.hasUnfinishedCreation(config)).toBe(true);
    await faults({});
    const made = await second.createServer(config);
    expect(made.attachedVolumes).toHaveLength(1);
    expect(await things()).toHaveLength(2);
  });

  it('leaves nothing to pay for when a node cannot be made', async () => {
    const ovh = provider();
    await faults({ NoRoom: true });
    const failure = await ovh.createServer(node()).catch((e: Error) => e);
    expect(failure).toBeInstanceOf(OperationFailedError);
    expect((failure as Error).message).toMatch(/GRA11/);
    expect(await things()).toEqual([]);
    expect(await ovh.hasUnfinishedCreation(node())).toBe(false);
  });

  it('leaves alone a node in use when making it again fails', async () => {
    const ovh = provider();
    const { serverId } = await ovh.createServer(node());
    await faults({ NoRoom: true });
    const run = processes[0].step.bind(processes[0]);
    // The provider does not show the first one while the second is made.
    jest.spyOn(processes[0], 'step').mockImplementation(((
      method: string,
      connection: never,
      params: never,
      at: { resources: { id: string }[] },
    ) =>
      method === 'servers.create'
        ? Promise.resolve({
            state: 'failed',
            resources: at.resources,
            error: { code: 'capacity', message: 'No room.' },
          })
        : run(method as never, connection, params, at as never)) as never);
    await expect(ovh.createServer(node())).rejects.toThrow('No room.');
    expect(await ovh.getServerStatus(serverId)).toBe('running');
    expect(await ovh.hasUnfinishedCreation(node())).toBe(true);
  });

  it('does not delete a running server unless told to', async () => {
    const ovh = provider();
    const { serverId } = await ovh.createServer(node());
    await expect(
      ovh.deleteServer({ server_id: serverId } as never),
    ).rejects.toThrow(/Server is running/);
    await ovh.powerOffServer(serverId);
    await ovh.deleteServer({ server_id: serverId } as never);
    expect(await things()).toEqual([]);
  });

  it('leaves the SSH keys of a person where they are', async () => {
    const said = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const ovh = provider();
    await gateway().call('sshKeys.ensure', {
      name: 'mine',
      publicKey: 'ssh-ed25519 AAAAC3Nza me',
    });
    const own = await ovh.createSSHKey('flui-key', 'ssh-ed25519 AAAAC3Nzb me');
    expect((await ovh.listSSHKeys()).map((key) => key.name)).toEqual([
      'flui-key',
    ]);
    await ovh.deleteSSHKey('mine');
    await ovh.deleteSSHKey(own.id);
    await ovh.deleteSSHKey(own.id);
    expect(said.mock.calls[0][0]).toMatch(/mine was not made by Flui/);
    const { keys } = await gateway().call('sshKeys.list', {});
    expect(keys.map((key) => key.name)).toEqual(['mine']);
  });

  it('says what is left when the cleaning fails too', async () => {
    const said = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const wrong = gateway();
    await faults({ NoRoom: true });
    const run = wrong.run.bind(wrong);
    jest
      .spyOn(wrong, 'run')
      .mockImplementation(((method: string, ...rest: []) =>
        method === 'resources.delete'
          ? Promise.reject(new Error('Not now.'))
          : run(
              method as never,
              ...(rest as unknown as [never, never]),
            )) as never);
    const ovh = new ModuleCloudProvider(wrong);
    await expect(ovh.createServer(node())).rejects.toThrow(/GRA11/);
    expect(said.mock.calls[0][0]).toMatch(/server node-1.*Not now/);
    const kept = await journal.load(
      labelSafe('ovh', 'server/cluster-1/node-1'),
      'servers.create',
    );
    expect(kept?.resources).toHaveLength(1);
  });

  it('turns a server off and on, and reads its console', async () => {
    const ovh = provider();
    const { serverId } = await ovh.createServer(node());
    await ovh.powerOffServer(serverId);
    expect(await ovh.getServerStatus(serverId)).toBe('stopped');
    await ovh.powerOnServer(serverId);
    expect(await ovh.getServerStatus(serverId)).toBe('running');
    expect(await ovh.getConsoleOutput(serverId)).toContain('cloud-init');
  });

  it('starts a server from a rescue system and back', async () => {
    const ovh = provider();
    const { serverId } = await ovh.createServer(node());
    const { region, image } = await ovh.rescueForRecovery(serverId);
    expect([region, image]).toEqual(['GRA11', 'Debian 12']);
    expect(await ovh.rescueStatus(serverId)).toBe('RESCUE');
    await ovh.unrescue(serverId, region);
    expect(await ovh.rescueStatus(serverId)).toBe('ACTIVE');
  });

  it('adds a subnet, joins a server and leaves', async () => {
    const ovh = provider();
    const { vnetId } = await network(ovh);
    expect(
      await ovh.addSubnet({
        vnetId,
        ipRange: '10.0.2.0/24',
        networkZone: 'GRA',
      }),
    ).toMatchObject({ ipRange: '10.0.2.0/24', subnetId: expect.any(String) });
    await ovh.deleteSubnet({ vnetId, ipRange: '10.0.2.0/24' });
    const { serverId } = await ovh.createServer(node());
    const { assignedIp } = await ovh.attachServerToVNet({ vnetId, serverId });
    expect(assignedIp).toMatch(/^10\.0\.1\./);
    expect((await ovh.getVNet(vnetId))?.attachedServerIds).toEqual([serverId]);
    await ovh.detachServerFromVNet({ vnetId, serverId });
    expect((await ovh.listVNets())[0]).toMatchObject({
      id: vnetId,
      attachedServerIds: [],
      subnets: [{ ipRange: '10.0.1.0/24' }],
    });
  });

  it('hands out a storage key and keeps no copy of it', async () => {
    const storage = new OvhEc2CredentialsService(
      {} as never,
      {} as never,
      gateway(),
    );
    const { secretKey } = await storage.ensureS3KeyPair();
    expect(secretKey).toBeTruthy();
    expect((await storage.ensureS3KeyPair()).secretKey).toBe(secretKey);
    expect(await journal.list()).toEqual([]);
  });

  it('lists sizes with a month worked out from the hour', async () => {
    const [size] = await provider().getNodeSizes();
    expect(size).toMatchObject({
      id: 'd2-4',
      cores: 2,
      memory: 4,
      disk: 50,
      storageType: 'local',
      cpuType: 'shared',
      supportsHourlyBilling: true,
    });
    expect(size.prices.find((p) => p.location === 'EU-WEST-PAR')).toEqual({
      location: 'EU-WEST-PAR',
      priceHourly: { net: '0.0206', gross: '0.0206' },
      priceMonthly: { net: '15.04', gross: '15.04' },
    });
    expect(size.availability?.[0]).toMatchObject({
      available: true,
      availabilityKnown: false,
    });
  });

  it.each([
    ['no account', () => undefined],
    ['a refused one', () => ({ accessKey: 'user-fake', secretKey: 'wrong' })],
  ])('still lists sizes with %s', async (_, which) => {
    account = which();
    const sizes = await provider().getNodeSizes();
    expect(sizes.map((size) => size.id)).toEqual(['d2-4']);
  });

  it('shows only what the module can do', () => {
    const methods = descriptor.methods.filter((m) => !m.startsWith('volumes.'));
    const poor = new ModuleCloudProvider(gateway({ methods }));
    expect(poor.expandVolume).toBeUndefined();
    expect(poor.listFluiManagedVolumes).toBeUndefined();
    expect(poor.createVNet).toBeInstanceOf(Function);
  });

  describe('its capabilities', () => {
    it('are the ones Flui had for this provider', () => {
      const ovh = new ModuleCapabilities(gateway());
      expect(ovh.getStaticCapabilities()).toMatchObject({
        credentialType: 'access_key_secret',
        firewall: { backend: 'host-nftables', managedEdge: false },
        vnetTopology: {
          scope: 'regional',
          vnetIpRange: { minPrefix: 8, maxPrefix: 30 },
        },
        vnetRequired: true,
        pricing: { currency: 'EUR', minimumCost: 0.0104 },
        features: { nodeProvisioning: true, privateNetworking: true },
      });
      expect(ovh.nodeTopology('eu-west-par-b')).toEqual({
        zone: 'eu-west-par-b',
        region: 'eu-west-par',
      });
      expect(ovh.nodeTopology('EU-WEST-PAR')?.zone).toBe('eu-west-par-a');
      expect(ovh.nodeTopology('GRA')).toBeNull();
      expect(ovh.nodeTopology('GRA11')).toBeNull();
      expect(ovh.haTopologies().map((t) => t.region)).toEqual([
        'eu-west-par',
        'eu-south-mil',
      ]);
    });

    it('show the locations of the account, or the known ones without it', async () => {
      const ovh = new ModuleCapabilities(gateway());
      expect((await ovh.getAvailableRegions()).map((r) => r.id)).toEqual([
        'EU-WEST-PAR',
        'GRA',
        'SBG',
      ]);
      account = undefined;
      jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      expect((await ovh.getAvailableRegions())[0]).toMatchObject({
        id: 'GRA',
        displayName: 'Gravelines, France',
        countryCode: 'FR',
        macroRegion: expect.any(String),
        available: true,
      });
    });

    it('ask for the account under the names already saved', async () => {
      const { credentialFields } = await new ModuleCapabilities(
        gateway(),
      ).getProviderInfo();
      expect(credentialFields.type).toBe('access_key_secret');
      expect(credentialFields.fields.map((f) => [f.key, f.secret])).toEqual([
        ['accessKey', false],
        ['secretKey', true],
      ]);
    });

    it('check an account before it is saved', async () => {
      const typed = account;
      account = undefined;
      const ovh = new ModuleCapabilities(gateway());
      const good = await ovh.validateCredentials(typed as never);
      expect(good.success).toBe(true);
      expect(good.availableRegions).toHaveLength(3);
      expect(
        await ovh.validateCredentials({
          ...typed,
          secretKey: 'wrong',
        } as never),
      ).toMatchObject({ success: false, message: expect.any(String) });
      expect(
        (await ovh.validateCredentials({ accessKey: 'x' } as never)).message,
      ).toMatch(/password required/);
    });
  });
});
