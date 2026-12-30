import { clusterDeletedMessage } from './left-at-provider';

describe('how a cluster deletion ends', () => {
  it('says nothing is left when nothing is', () => {
    expect(clusterDeletedMessage('hetzner', [])).toBe(
      'Cluster deleted successfully',
    );
  });

  it('names what is left, and warns about the bill only for what is paid', () => {
    const paid = clusterDeletedMessage('hetzner', [
      { kind: 'server', name: 'shop-master', id: '42' },
      { kind: 'firewall', name: 'of shop' },
    ]);
    expect(paid).toContain('server shop-master, firewall of shop');
    expect(paid).toContain('at Hetzner Cloud');
    expect(paid).toContain('possibly still billed');
    expect(
      clusterDeletedMessage('hetzner', [{ kind: 'ssh-key', name: 'k' }]),
    ).not.toContain('billed');
  });
});
