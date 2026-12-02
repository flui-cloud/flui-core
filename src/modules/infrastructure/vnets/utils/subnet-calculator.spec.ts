import { SubnetCalculator } from './subnet-calculator';

describe('SubnetCalculator', () => {
  describe('validateSubnetInRange', () => {
    it.each([
      ['10.0.0.0/16', '10.0.1.0/24', true],
      ['10.0.0.0/16', '10.0.0.0/16', true],
      ['10.0.0.0/16', '10.1.0.0/24', false],
      ['10.0.0.0/16', '10.0.0.0/15', false],
      ['192.168.0.0/16', '192.168.10.0/28', true],
      ['192.168.0.0/16', '192.169.0.0/28', false],
      ['10.0.0.0/16', 'not-a-cidr', false],
    ])('%s holds %s: %s', (vnet, subnet, expected) => {
      expect(SubnetCalculator.validateSubnetInRange(vnet, subnet)).toBe(
        expected,
      );
    });

    it('refuses octets written with a leading zero', () => {
      expect(
        SubnetCalculator.validateSubnetInRange('10.0.0.0/16', '010.0.1.0/24'),
      ).toBe(false);
      expect(() => SubnetCalculator.parseVNetCIDR('10.0.08.0/24')).toThrow(
        'Invalid CIDR notation: 10.0.08.0/24',
      );
    });
  });

  describe('calculateNextSubnetRange', () => {
    it('starts at the beginning of an empty network', () => {
      expect(
        SubnetCalculator.calculateNextSubnetRange('10.0.0.0/16', [], 28),
      ).toBe('10.0.0.0/28');
    });

    it('fills the first gap', () => {
      expect(
        SubnetCalculator.calculateNextSubnetRange(
          '10.0.0.0/16',
          ['10.0.0.0/28', '10.0.0.32/28'],
          28,
        ),
      ).toBe('10.0.0.16/28');
    });

    it('keeps a block aligned to its own size after a smaller subnet', () => {
      expect(
        SubnetCalculator.calculateNextSubnetRange(
          '10.0.0.0/16',
          ['10.0.0.0/28'],
          24,
        ),
      ).toBe('10.0.1.0/24');
    });

    it('never hands out a block inside a larger existing subnet', () => {
      expect(
        SubnetCalculator.calculateNextSubnetRange(
          '10.0.0.0/16',
          ['10.0.0.0/24'],
          28,
        ),
      ).toBe('10.0.1.0/28');
    });

    it('works above 128.0.0.0', () => {
      expect(
        SubnetCalculator.calculateNextSubnetRange(
          '192.168.0.0/16',
          ['192.168.0.0/28'],
          28,
        ),
      ).toBe('192.168.0.16/28');
    });

    it('returns null when the network is full', () => {
      expect(
        SubnetCalculator.calculateNextSubnetRange(
          '10.0.0.0/27',
          ['10.0.0.0/28', '10.0.0.16/28'],
          28,
        ),
      ).toBeNull();
    });

    it('ignores existing ranges it cannot read', () => {
      expect(
        SubnetCalculator.calculateNextSubnetRange(
          '10.0.0.0/16',
          ['garbage'],
          28,
        ),
      ).toBe('10.0.0.0/28');
    });

    it('refuses a subnet larger than the network', () => {
      expect(() =>
        SubnetCalculator.calculateNextSubnetRange('10.0.0.0/16', [], 8),
      ).toThrow(
        'Failed to calculate next subnet: Subnet size /8 must be larger than or equal to VNet size /16',
      );
    });
  });

  describe('doSubnetsOverlap', () => {
    it.each([
      ['10.0.0.0/24', '10.0.0.128/25', true],
      ['10.0.0.0/24', '10.0.1.0/24', false],
      ['192.168.1.0/24', '192.168.0.0/16', true],
      ['10.0.0.0/24', 'garbage', false],
    ])('%s and %s: %s', (a, b, expected) => {
      expect(SubnetCalculator.doSubnetsOverlap(a, b)).toBe(expected);
    });
  });
});
