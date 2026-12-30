import { FirewallRuleDto } from '../../../providers/dto/firewall.dto';
import { openToOwnNetwork } from '../utils/own-network-rules';
import { FirewallNetworkService } from './firewall-network.service';

const web: FirewallRuleDto = {
  description: 'web',
  direction: 'in',
  protocol: 'tcp',
  port: '443',
  sourceIps: ['0.0.0.0/0'],
};
const cluster = {
  provider: 'north',
  metadata: { vnetConfig: { vnetId: 'n1' } },
} as never;

function service(firewall: object, supported = true) {
  const findOne = jest.fn(async ({ where }: { where: { id: string } }) =>
    where.id === 'n1'
      ? { ipRange: '10.2.0.0/16', providerResourceId: 'place:net' }
      : null,
  );
  return new FirewallNetworkService(
    { findOne } as never,
    {
      isProviderSupported: () => supported,
      getCapabilitiesService: () => ({
        getStaticCapabilities: () => ({ firewall }),
      }),
    } as never,
  );
}

describe('a firewall that belongs to a private network', () => {
  const inNetwork = service({
    belongsToNetwork: true,
    coversPrivateTraffic: true,
  });

  it('is made in the network of its cluster', async () => {
    expect(await inNetwork.networkIdFor(cluster)).toBe('place:net');
    expect(await inNetwork.rangeToOpen(cluster)).toBe('10.2.0.0/16');
  });

  it('is not made when the cluster has no network', async () => {
    const alone = { provider: 'north', metadata: {} } as never;
    await expect(inNetwork.networkIdFor(alone)).rejects.toThrow(
      'the cluster has none',
    );
    expect(await inNetwork.rangeToOpen(alone)).toBeNull();
  });

  it('changes nothing for the other providers', async () => {
    for (const other of [service({}), service({}, false)]) {
      expect(await other.networkIdFor(cluster)).toBeUndefined();
      expect(await other.rangeToOpen(cluster)).toBeNull();
    }
  });
});

describe('the servers of one cluster', () => {
  it('are let through to each other, once', () => {
    const rules = openToOwnNetwork([web], '10.2.0.0/16');
    expect(rules).toHaveLength(4);
    expect(rules[1]).toMatchObject({
      direction: 'in',
      protocol: 'tcp',
      sourceIps: ['10.2.0.0/16'],
    });
    expect(rules[1].port).toBeUndefined();
    expect(openToOwnNetwork(rules, '10.2.0.0/16')).toEqual(rules);
    expect(openToOwnNetwork([web], null)).toEqual([web]);
  });
});
