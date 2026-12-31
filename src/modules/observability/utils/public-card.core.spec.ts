import { publicCardOf } from './public-card.core';

describe('the card a server reaches the internet through', () => {
  it.each([
    ['Hetzner', ['cni0', 'enp7s0', 'eth0', 'flui0', 'lo'], 'eth0'],
    ['Vultr', ['enp8s0', 'enp1s0', 'flannel.1'], 'enp1s0'],
    ['OVHcloud', ['ens7', 'ens3', 'flui0'], 'ens3'],
    ['Scaleway', ['ens5', 'ens2'], 'ens2'],
    ['AWS', ['cni0', 'ens5', 'flannel.1', 'flui0', 'veth16f244d6'], 'ens5'],
    ['Google', ['ens4', 'veth0a', 'cni0'], 'ens4'],
    ['ten slots on', ['ens10', 'ens3'], 'ens3'],
  ])('%s', (_, cards, expected) => {
    expect(publicCardOf(cards)).toBe(expected);
  });

  it('is unknown when only software cards are seen', () => {
    expect(publicCardOf(['lo', 'cni0', 'veth1'])).toBeNull();
  });
});
