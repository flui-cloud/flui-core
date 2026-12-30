import { freeNetworkRange, subnetRangeIn } from './network-range';

describe('freeNetworkRange', () => {
  it('starts past the range most control clusters have', () => {
    expect(freeNetworkRange(['10.0.0.0/16'])).toBe('10.1.0.0/16');
  });

  it('skips what is taken, whatever its size', () => {
    expect(
      freeNetworkRange(['10.0.0.0/14', '10.4.7.0/24', 'fd00::/64', null]),
    ).toBe('10.5.0.0/16');
  });

  it('never takes the ranges every cluster uses inside', () => {
    const taken = Array.from({ length: 256 }, (_, i) => `10.${i}.0.0/16`);
    const free = taken.filter(
      (one) => !['10.42.0.0/16', '10.43.0.0/16', '10.250.0.0/16'].includes(one),
    );
    expect(() => freeNetworkRange(free)).toThrow('Create a network yourself');
  });

  it('is as large as the provider allows', () => {
    expect(freeNetworkRange([], { minPrefix: 20, maxPrefix: 28 })).toBe(
      '10.1.0.0/20',
    );
    expect(freeNetworkRange([], { minPrefix: 8, maxPrefix: 29 })).toBe(
      '10.1.0.0/16',
    );
  });
});

describe('subnetRangeIn', () => {
  it('leaves room for more than one in a network', () => {
    expect(subnetRangeIn('10.1.0.0/16')).toBe('10.1.0.0/24');
  });

  it('is never larger than the network', () => {
    expect(subnetRangeIn('10.1.0.0/26', { minPrefix: 16, maxPrefix: 28 })).toBe(
      '10.1.0.0/26',
    );
  });
});
