jest.mock('@kubernetes/client-node', () => ({}));

import {
  ModuleStorage,
  ModuleStorageKeys,
  ModuleStoragePreset,
} from './module-storage';

const acme = (over: Partial<ModuleStorage> = {}) =>
  ({
    provider: 'acme',
    name: 'Acme Boxes',
    forcePathStyle: false,
    connection: { fields: [] },
    locations: [
      { id: 'east', name: 'East', endpoint: 'https://{space}.acme.example' },
      { id: 'west', name: 'West', endpoint: 'https://west.acme.example' },
    ],
    defaultLocation: 'east',
    ...over,
  }) as unknown as ModuleStorage;

const waitOf = (settlesIn?: number) => {
  const nothing = {} as never;
  return new ModuleStorageKeys(
    acme({ settlesIn }),
    nothing,
    nothing,
    nothing,
    nothing,
    nothing,
    nothing,
    nothing,
  ).about.settlesInMs;
};

describe('the storage of a module, as Flui offers it', () => {
  it('leaves an address that needs a setting for the person to write', () => {
    const offered = new ModuleStoragePreset(acme()).describe();
    expect(offered.defaultEndpoint).toBeUndefined();
    expect(offered.regions?.map(({ endpoint }) => endpoint)).toEqual([
      '',
      'https://west.acme.example',
    ]);
  });

  it('waits for a new key as long as the module says, within reason', () => {
    expect(waitOf(60)).toBe(60_000);
    expect(waitOf()).toBe(20_000);
    expect(waitOf(3600)).toBe(600_000);
  });
});
