jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { DEFAULT_INSTANCE_LIMITS } from '../core/instance-limits.core';
import { settingsWorld } from '../testing/settings-world';
import { StackInstanceDefaultsService } from './stack-instance-defaults.service';

const USER = { userId: 'u1' } as never;

function world() {
  const row = { id: 's1', deletedAt: null, instanceDefaults: null as unknown };
  const rows = Object.assign(new MemoryRepository([row]), { manager: {} });
  const state = { saved: true, may: true, limits: DEFAULT_INSTANCE_LIMITS };
  const { place, settings } = settingsWorld();
  const service = new StackInstanceDefaultsService(
    rows as never,
    {
      get: async () => ({
        id: 's1',
        saved: state.saved,
        clusterId: 'c1',
        instanceDefaults: row.instanceDefaults,
      }),
      changeable: async () => state.may,
    } as never,
    {
      boundsOf: async () => ({
        limits: state.limits,
        of: () => 'this project',
      }),
    } as never,
    settings,
  );
  const set = (dto: object) => service.set(USER, 'p1', 's1', dto as never);
  return { row, state, place, set };
}
const listed = (address: string) => ({
  mode: 'listed',
  addresses: [{ address, ports: [{ port: 443, protocol: 'TCP' }] }],
});

describe('what the instances of a stack start from', () => {
  it('replaces what was there, and goes when nothing is left of it', async () => {
    const { set, row } = world();
    await set({ hours: 8, network: listed('192.0.2.10'), signIn: true });
    expect(row.instanceDefaults).toEqual({
      hours: 8,
      network: listed('192.0.2.10/32'),
      signIn: true,
    });
    expect((await set({ hours: 4 })).instanceDefaults).toEqual({ hours: 4 });
    await set({});
    expect(row.instanceDefaults).toBeNull();
  });

  it('is held to what a new one is held to', async () => {
    const { set, row, state, place } = world();
    await expect(set({ hours: 400 })).rejects.toThrow('limit of this project');
    await expect(set({ signIn: false })).rejects.toThrow('does not allow it');
    await expect(set({ network: listed('198.51.100.200') })).rejects.toThrow(
      'a server of',
    );
    await expect(set({ network: listed('192.168.4.4') })).rejects.toThrow(
      'a private address',
    );
    expect(row.instanceDefaults).toBeNull();
    state.limits = { ...DEFAULT_INSTANCE_LIMITS, openAddresses: true };
    place.managers.add('u1');
    await set({ signIn: false, network: listed('192.168.4.4') });
    expect(row.instanceDefaults).toMatchObject({ signIn: false });
  });

  it('lets somebody who does not manage the cluster change the rest and leave its private address', async () => {
    const { set, row, place } = world();
    place.managers.add('u1');
    await set({ hours: 8, network: listed('192.168.4.4') });
    place.managers.clear();
    const { network } = row.instanceDefaults as { network: object };
    await set({ hours: 4, network });
    expect(row.instanceDefaults).toEqual({ hours: 4, network });
    await expect(
      set({ hours: 4, network: listed('192.168.4.5') }),
    ).rejects.toThrow('a private address');
  });

  it('needs a stack that is saved, and somebody who may change it', async () => {
    const { set, row, state } = world();
    state.may = false;
    await expect(set({ hours: 4 })).rejects.toMatchObject({ status: 403 });
    Object.assign(state, { may: true, saved: false });
    await expect(set({ hours: 4 })).rejects.toThrow('Save this stack');
    expect(row.instanceDefaults).toBeNull();
  });
});
