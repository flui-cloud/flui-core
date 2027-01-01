import { CloudProvider } from '../enums/cloud-provider.enum';
import { ModuleOnSimulator, simulators } from './testing/module-on-simulator';

interface Case {
  region: string;
  machine: string;
  /** Kept inside the private network, and holding between its servers too. */
  inNetwork: boolean;
  volumeGb: number;
}

const CASES: Record<string, Case> = {
  vultr: {
    region: 'ams',
    machine: 'vc2-2c-4gb',
    inNetwork: false,
    volumeGb: 20,
  },
  aws: {
    region: 'eu-south-1',
    machine: 't3.medium',
    inNetwork: true,
    volumeGb: 20,
  },
  google: {
    region: 'europe-west4',
    machine: 'e2-medium',
    inNetwork: true,
    volumeGb: 20,
  },
  oracle: {
    region: 'eu-frankfurt-1',
    machine: 'VM.Standard.E4.Flex-2-4',
    inNetwork: true,
    volumeGb: 50,
  },
  azure: {
    region: 'italynorth',
    machine: 'Standard_B2s',
    inNetwork: true,
    volumeGb: 20,
  },
};

const withSimulators = simulators ? describe : describe.skip;

withSimulators.each(Object.entries(CASES))('a cluster at %s', (id, at) => {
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
  let on: ModuleOnSimulator;

  beforeAll(async () => {
    on = await ModuleOnSimulator.start(id);
  });

  afterAll(() => on.stop());

  it('makes a cluster behind its firewall and leaves nothing afterwards', async () => {
    const { found } = on;
    const before = await on.things();
    const provider = found.cloud[0].service;
    const firewall = found.firewallOf(id as CloudProvider)!;

    const { vnetId } = await provider.createVNet!({
      name: `${name}-network`,
      ipRange: '10.20.0.0/16',
      networkZone: at.region,
      subnets: [{ networkZone: at.region, ipRange: '10.20.0.0/20' }],
      labels: cluster,
    } as never);
    const { firewallId } = await firewall.createFirewall({
      name: `flui-${name}-c1hrux`,
      location: at.region,
      networkId: at.inNetwork ? vnetId : undefined,
      rules: [ssh],
      labels: firewallLabels,
      applyToLabelSelector: `flui-cluster-id=${clusterId}`,
    });
    const key = await provider.createSSHKey!(
      `flui-bootstrap-cluster-${name}-myaabjw2`,
      'ssh-ed25519 AAAAC3Nza',
    );
    const { serverId, attachedVolumes } = await provider.createServer({
      name: `${name}-master`,
      server_type: at.machine,
      location: at.region,
      image: 'ubuntu-24.04',
      firewalls: [firewallId],
      networks: [vnetId],
      ssh_keys: [key.id],
      attachedVolumes: [
        { name: `${name}-flui-shared`, sizeGb: 20, labels: nodeLabels },
      ],
      labels: nodeLabels,
    } as never);

    expect(attachedVolumes).toMatchObject([{ sizeGb: at.volumeGb }]);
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

    await provider.deleteServer({
      server_id: serverId,
      force: true,
    } as never);
    await firewall.deleteFirewall(firewallId);
    await provider.deleteVNet!(vnetId);
    await provider.deleteVolume!(attachedVolumes![0].volumeId);
    await provider.deleteSSHKey!(key.id);
    expect(await provider.getServerStatus(serverId)).toBe('not-found');
    expect(await firewall.getFirewall(firewallId)).toBeNull();
    expect(await on.things()).toEqual(before);
    expect((await provider.listSSHKeys?.()) ?? []).toEqual([]);
  });

  it('says what it can do', () => {
    expect(
      on.found.capabilities[0].service.getStaticCapabilities(),
    ).toMatchObject({
      vnetRequired: true,
      firewall: {
        backend: 'managed-api',
        supportsSshAllowlist: true,
        belongsToNetwork: at.inNetwork || undefined,
        coversPrivateTraffic: at.inNetwork || undefined,
      },
      features: { nodeProvisioning: true },
    });
  });
});

withSimulators("servers on one's own computers", () => {
  let on: ModuleOnSimulator;

  beforeAll(async () => {
    on = await ModuleOnSimulator.start('proxmox');
  });

  afterAll(() => on.stop());

  it('get a free address, and take their volumes with them', async () => {
    const provider = on.found.cloud[0].service;
    const before = await on.things();
    const key = await provider.createSSHKey!('flui-a', 'ssh-ed25519 AAAAC3Nza');
    const labels = [{ key: 'flui-cluster-id', value: 'a' }];
    const make = (name: string) =>
      provider.createServer({
        name,
        server_type: '2c-4g',
        location: 'pve1',
        image: 'ubuntu-24.04',
        ssh_keys: [key.id],
        user_data: '#!/bin/bash\ntrue',
        attachedVolumes: [{ name: `${name}-shared`, sizeGb: 20, labels }],
        labels,
      } as never);
    const made = await Promise.all([make('one'), make('two')]);

    const servers = await provider.listServersAsDto!();
    expect(servers.map(({ private_ip }) => private_ip).sort()).toEqual([
      '192.168.1.50',
      '192.168.1.51',
    ]);
    expect(made[0].attachedVolumes).toMatchObject([{ sizeGb: 20 }]);
    expect(provider.firstScriptOverSsh).toEqual({ user: 'ubuntu' });
    expect(provider.volumesGoWithServer).toBe(true);
    expect(provider.deleteVolume).toBeUndefined();
    expect(provider.createVNet).toBeUndefined();
    expect(on.found.firewallOf('proxmox' as CloudProvider)).toBeUndefined();
    expect(
      on.found.capabilities[0].service.getStaticCapabilities().ownAddresses,
    ).toBe(true);

    for (const { serverId } of made) {
      await provider.deleteServer({
        server_id: serverId,
        force: true,
      } as never);
    }
    await provider.deleteSSHKey!(key.id);
    expect(await on.things()).toEqual(before);
  });
});

withSimulators('a cluster in the cloud of a company', () => {
  let on: ModuleOnSimulator;

  beforeAll(async () => {
    on = await ModuleOnSimulator.start('openstack');
  });

  afterAll(() => on.stop());

  it('has the firewall on its servers, and leaves nothing afterwards', async () => {
    const provider = on.found.cloud[0].service;
    const before = await on.things();
    const labels = [
      { key: 'managed-by', value: 'flui-cloud' },
      { key: 'flui-cluster-id', value: '80fb99ec-e9f6-46f9-9444-acf67e785e92' },
    ];
    const { vnetId } = await provider.createVNet!({
      name: 'a-shop-with-a-rather-long-name-in-amsterdam-network',
      ipRange: '10.20.0.0/16',
      networkZone: 'RegionOne',
      subnets: [{ networkZone: 'RegionOne', ipRange: '10.20.0.0/20' }],
      labels,
    } as never);
    const key = await provider.createSSHKey!('flui-a', 'ssh-ed25519 AAAAC3Nza');
    const { serverId, attachedVolumes } = await provider.createServer({
      name: 'shop-master',
      server_type: 'm1.medium',
      location: 'RegionOne',
      image: 'ubuntu-24.04',
      networks: [vnetId],
      ssh_keys: [key.id],
      user_data: '#!/bin/bash\ntrue',
      attachedVolumes: [{ name: 'shop-shared', sizeGb: 20, labels }],
      labels,
    } as never);

    const [server] = await provider.listServersAsDto!();
    expect(server.public_ip).toMatch(/^203\.0\.113\./);
    expect(server.private_ip).toMatch(/^10\.20\./);
    expect(attachedVolumes).toMatchObject([{ sizeGb: 20 }]);
    expect(on.found.firewallOf('openstack' as CloudProvider)).toBeUndefined();

    await provider.deleteServer({ server_id: serverId, force: true } as never);
    await provider.deleteVNet!(vnetId);
    await provider.deleteVolume!(attachedVolumes![0].volumeId);
    await provider.deleteSSHKey!(key.id);
    expect(await provider.getServerStatus(serverId)).toBe('not-found');
    expect(await on.things()).toEqual(before);
  });

  it('works where a location has no country and nothing has a price', async () => {
    const { service } = on.found.capabilities[0];
    expect(service.getStaticCapabilities()).toMatchObject({
      vnetRequired: true,
      firewall: { backend: 'host-nftables' },
      features: { nodeProvisioning: true },
    });
    const [region] = await service.getAvailableRegions();
    expect(region).toMatchObject({ name: 'RegionOne', available: true });
    expect(region.country).toBeUndefined();
    const sizes = await on.found.cloud[0].service.getNodeSizes!(true);
    expect(sizes.map(({ name }) => name)).toContain('m1.medium');
    expect(sizes.every(({ prices }) => !prices?.length)).toBe(true);
  });
});
