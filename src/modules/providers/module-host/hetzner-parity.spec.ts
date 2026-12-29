import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LabelService } from '../../common/services/label.service';
import { HetznerCapabilitiesService } from '../implementations/hetzner/hetzner-capabilities.service';
import { NodeSizeMapper } from '../mappers/node-size.mapper';
import { PricingMapper } from '../mappers/pricing.mapper';
import { HetznerDnsService } from '../services/hetzner-dns.service';
import { HetznerFirewallService } from '../services/hetzner-firewall.service';
import { HetznerProviderService } from '../services/hetzner-provider.service';
import { Descriptor } from './contract.generated';
import { ModuleCapabilities } from './module-capabilities';
import { ModuleCloudProvider } from './module-cloud-provider';
import { ModuleProcess } from './module-process';
import { MemoryOperationStore } from './operation-runner';
import { ModuleGateway } from './provider-modules';

/**
 * The Hetzner code in this repository and the Hetzner module, asked the same
 * things about the same simulated project. What differs is written down here.
 */
const DIR = process.env.FLUI_FAKE_MODULE_DIR ?? '';
const BINARY = join(DIR, 'flui-provider-hetzner');
const live = DIR && existsSync(BINARY) ? describe : describe.skip;
const TOKEN = 'fake-hetzner-token-0123456789';

live('Hetzner, from this repository and from its module', () => {
  let project: ChildProcess;
  let process_: ModuleProcess;
  let gateway: ModuleGateway;
  let config: ConfigService;
  let old: HetznerProviderService;
  let now: ModuleCloudProvider;
  const credentials = { getActiveApiToken: async () => TOKEN } as never;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'debug').mockImplementation();
    project = spawn(join(DIR, 'fakehetzner'), {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const url = await new Promise<string>((up) =>
      project.stdout?.once('data', (d: Buffer) => up(d.toString().trim())),
    );
    const descriptor = JSON.parse(
      execFileSync(BINARY, ['describe']).toString(),
    ) as Descriptor;
    process_ = new ModuleProcess({ provider: 'hetzner', path: BINARY });
    gateway = new ModuleGateway(
      descriptor,
      process_,
      { journal: new MemoryOperationStore(), installation: async () => 'home' },
      { credentials, settings: { address: url } },
    );
    config = new ConfigService({ HETZNER_API_BASE_PATH: url });
    // The network service reads it from here and nowhere else.
    process.env.HETZNER_API_BASE_PATH = url;
    old = new HetznerProviderService(
      config,
      credentials,
      new NodeSizeMapper(),
      new PricingMapper(),
      new LabelService(),
    );
    now = new ModuleCloudProvider(gateway);
  });

  afterAll(async () => {
    delete process.env.HETZNER_API_BASE_PATH;
    jest.restoreAllMocks();
    await process_?.close();
    project?.kill('SIGKILL');
  });

  it('servers', async () => {
    const view = (servers: Awaited<ReturnType<typeof now.listServersAsDto>>) =>
      servers.map(({ updated_at, lastSyncAt, status, ...rest }) => ({
        ...rest,
        public_ip: rest.public_ip ?? null,
        private_ip: rest.private_ip ?? null,
        status: status === 'off' ? 'stopped' : status,
      }));
    expect(view(await now.listServersAsDto())).toEqual(
      view(await old.listServersAsDto()),
    );
  });

  it('volumes', async () => {
    const [before, after] = [
      await old.listFluiManagedVolumes(),
      await now.listFluiManagedVolumes(),
    ];
    expect(before).toHaveLength(1);
    expect(after).toEqual(before);
  });

  it('SSH keys, without the ones added by hand', async () => {
    const view = (keys: Awaited<ReturnType<typeof now.listSSHKeys>>) =>
      keys.map(({ id, name, publicKey, fingerprint, createdAt, tags }) => ({
        id,
        name,
        publicKey,
        fingerprint,
        createdAt,
        tags,
      }));
    const before = view(await old.listSSHKeys());
    expect(before).toHaveLength(1);
    expect(view(await now.listSSHKeys())).toEqual(before);
  });

  it('networks', async () => {
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
    const view = (networks: Awaited<ReturnType<typeof now.listVNets>>) =>
      networks.map((network) => ({
        ...network,
        subnets: network.subnets.map((subnet) => ({
          ...subnet,
          type: undefined,
        })),
      }));
    const before = await old.listVNets();
    expect(before).toHaveLength(1);
    expect(plain(view(await now.listVNets()))).toEqual(plain(view(before)));
  });

  it('firewalls, where the module also names the servers chosen by label', async () => {
    const [before] = await new HetznerFirewallService(
      config,
      credentials,
      new LabelService(),
    ).listFirewalls();
    const { firewalls } = await gateway.call('firewalls.list', {});
    const [after] = firewalls;
    expect(after).toMatchObject({
      id: before.id,
      name: before.name,
      labels: before.labels,
      servers: ['1001', '1002'],
    });
    expect(before.appliedTo.map((to) => to.serverId)).toEqual(['1001', '']);
    expect(after.rules).toEqual(
      before.rules.map((rule) => ({
        description: rule.description,
        direction: rule.direction,
        protocol: rule.protocol,
        ...(rule.port ? { port: rule.port } : {}),
        peers: rule.direction === 'in' ? rule.sourceIps : rule.destinationIps,
      })),
    );
  });

  it('records of a domain', async () => {
    const dns = new HetznerDnsService(config, credentials);
    const [zone] = await dns.listZones();
    const { zones } = await gateway.call('dns.zones', {});
    expect(zones[0]).toMatchObject({ id: zone.zoneId, name: zone.name });
    const { records } = await gateway.call('dns.records', {
      zone: zones[0].id,
    });
    expect(
      records.map(({ id, zone: zoneId, type, name, value, ttl }) => ({
        recordId: id,
        zoneId,
        type,
        name,
        value,
        ttl,
      })),
    ).toEqual(
      (await dns.listRecords(zone.zoneId)).map(
        ({ recordId, zoneId, type, name, value, ttl }) => ({
          recordId,
          zoneId,
          type,
          name,
          value,
          ttl,
        }),
      ),
    );
  });

  it('sizes, where the module leaves out a place that no longer sells one', async () => {
    const view = (sizes: Awaited<ReturnType<typeof now.getNodeSizes>>) =>
      sizes
        .map((size) => ({
          name: size.name,
          cores: size.cores,
          memory: size.memory,
          disk: size.disk,
          architecture: size.architecture,
          prices: size.prices,
          leaving: size.availability
            ?.filter((one) => one.deprecated)
            .map((one) => one.location),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    const before = view(await old.getNodeSizes());
    const after = view(await now.getNodeSizes(true));
    const cpx11 = before.findIndex((size) => size.name === 'cpx11');
    expect(before[cpx11].leaving).toEqual(['fsn1', 'hel1']);
    expect(after[cpx11].leaving).toEqual(['hel1']);
    before.splice(cpx11, 1);
    after.splice(cpx11, 1);
    expect(after).toEqual(before);
  });

  it('sizes on their way out everywhere, which the code here no longer sees', async () => {
    const leaving = (sizes: Awaited<ReturnType<typeof now.getNodeSizes>>) =>
      sizes.filter((size) => size.deprecated).map((size) => size.name);
    expect(leaving(await old.getNodeSizes())).toEqual([]);
    expect(leaving(await now.getNodeSizes(true))).toEqual(['cpx11']);
  });

  it('what the provider can do', async () => {
    const before = new HetznerCapabilitiesService(config, credentials);
    const after = new ModuleCapabilities(gateway);
    const { features, vnetTopology, credentialType, ...rest } =
      before.getStaticCapabilities();
    const module = after.getStaticCapabilities();
    expect(module).toMatchObject(rest);
    expect(module.credentialType).toBe(credentialType);
    expect(module.vnetTopology).toEqual({
      ...vnetTopology,
      supportsRoutes: false,
    });
    expect(module.features).toEqual({
      ...features,
      loadBalancers: false,
      snapshots: false,
      nodeProvisioning: false,
    });
    expect(after.haTopologies()).toEqual(before.haTopologies());
    for (const place of ['fsn1', 'ash', 'sin', 'nowhere', '', null]) {
      expect(after.nodeTopology(place)).toEqual(before.nodeTopology(place));
    }
    expect((await after.getProviderInfo()).credentialFields).toEqual(
      (await before.getProviderInfo()).credentialFields,
    );
  });
});
