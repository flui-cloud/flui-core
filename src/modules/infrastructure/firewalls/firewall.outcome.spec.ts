import { firewallEnabled, hostLayerSet } from './firewall.outcome';

const nodes = [
  { nodeId: 'n1', serverName: 'one' },
  { nodeId: 'n2', serverName: 'two' },
];
const firewall = (coverageStatus: string, over: object = {}) => ({
  coverageStatus,
  clusterInfo: { nodes },
  metadata: { attachment: { attachedNodeIds: ['n1'] } },
  ...over,
});

describe('the firewall of a cluster', () => {
  it('is on only when every server is behind it', () => {
    expect(firewallEnabled(firewall('FULL')).state).toBe('succeeded');
    expect(firewallEnabled(firewall('PARTIAL'))).toEqual({
      state: 'failed',
      reason: 'partly_done',
      says: 'The rules are in place, but 1 of 2 servers are not covered: two.',
    });
    expect(firewallEnabled(firewall('ORPHANED')).state).toBe('failed');
  });

  it('is not called on when it could not be checked', () => {
    expect(
      firewallEnabled(
        firewall('UNKNOWN', { metadata: { attachment: { error: 'timeout' } } }),
      ),
    ).toMatchObject({
      state: 'uncertain',
      says: expect.stringContaining('timeout'),
    });
    expect(firewallEnabled(null).state).toBe('uncertain');
  });

  it('mentions the second firewall when that one is missing', () => {
    expect(
      firewallEnabled(
        firewall('FULL', { hostLayer: { state: 'failed', reason: 'no SSH' } }),
      ).says,
    ).toContain('no SSH');
  });
});

describe('the firewall on the servers themselves', () => {
  const set = (enabled: boolean, hostLayer?: object) =>
    hostLayerSet({ hostLayer }, { params: {}, query: {}, body: { enabled } });

  it('is judged against what was asked', () => {
    expect(set(true, { state: 'applied', appliedNodes: 2 }).says).toBe(
      'The firewall is on, on 2 servers.',
    );
    expect(set(false, { state: 'off' }).state).toBe('succeeded');
    expect(
      set(true, { state: 'blocked', reason: 'no private network' }),
    ).toEqual({
      state: 'failed',
      reason: 'blocked',
      says: 'The choice was saved, but the firewall is not on the servers yet: no private network',
    });
    expect(set(false, { state: 'removing' }).state).toBe('failed');
    expect(set(true).state).toBe('uncertain');
  });
});
