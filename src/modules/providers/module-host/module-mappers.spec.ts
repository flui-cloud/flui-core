import type { Machine, Server } from './contract.generated';
import { toInstance, toNodeSize } from './module-mappers';

const machine: Machine = {
  id: 'Standard_B2als_v2',
  name: 'B2als v2',
  vcpu: 2,
  memoryGb: 4,
  disk: { gb: 30, smallestGb: 30, kind: 'network' },
  cpu: 'shared',
  architecture: 'x86',
  bareMetal: false,
  managedFirewall: true,
  offers: [
    { location: 'germanywestcentral', orderable: true },
    { location: 'italynorth', orderable: false },
  ],
};

describe('a machine of a provider module', () => {
  it('is ordered by the code of the provider, which a person reads by its name', () => {
    const size = toNodeSize(machine);
    expect(size.name).toBe('Standard_B2als_v2');
    expect(size.label).toBe('B2als v2');
    expect(size.smallestDisk).toBe(30);
  });

  it('has no second name when the provider uses one', () => {
    expect(toNodeSize({ ...machine, name: machine.id }).label).toBeUndefined();
  });

  it('is on offer where the provider sells it, with or without a price', () => {
    const { availability, prices } = toNodeSize(machine);
    expect(availability?.map((entry) => entry.location)).toEqual([
      'germanywestcentral',
    ]);
    expect(prices).toEqual([]);
  });
});

describe('a server of a provider module', () => {
  const addressOf = (addresses: Partial<Server['addresses']>) =>
    toInstance(
      'proxmox' as never,
      {
        id: '100',
        name: 'one',
        status: 'running',
        labels: {},
        addresses: { private: [], ...addresses },
      } as never,
      [],
    ).ipConfig.v4?.ip;

  it('is known by its public address, or by the private one when it has no other', () => {
    const inside = [{ ip: '10.77.0.50' }] as never;
    expect(addressOf({ public4: '88.0.0.1', private: inside })).toBe(
      '88.0.0.1',
    );
    expect(addressOf({ private: inside })).toBe('10.77.0.50');
    expect(addressOf({})).toBeUndefined();
  });
});
