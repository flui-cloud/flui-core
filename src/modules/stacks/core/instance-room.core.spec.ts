import { DEFAULT_INSTANCE_LIMITS } from './instance-limits.core';
import {
  HeldRoom,
  NeedMember,
  hasRoom,
  needOf,
  outstanding,
  tooLarge,
  waitsForRoom,
} from './instance-room.core';

const app = (more: Partial<NeedMember> = {}): NeedMember =>
  ({
    id: 'a',
    resources: {
      cpu: { request: '200m', limit: '1' },
      memory: { request: '256Mi', limit: '1Gi' },
    },
    ...more,
  }) as NeedMember;

describe('what an instance takes', () => {
  it('adds up its applications, with every copy that may start in the ceiling', () => {
    const scaled = app({
      replicas: 2,
      scaling: { enabled: true, horizontal: { enabled: true, max: 4 } },
    });
    expect(needOf([app(), scaled])).toEqual({
      cpuMillicores: 600,
      memoryMi: 768,
      peakMemoryMi: 3072,
      mostCpuMillicores: 5000,
      mostMemoryMi: 5120,
      storageMi: 0,
    });
  });

  it('counts what is rendered for an application that declares nothing', () => {
    expect(needOf([app({ resources: undefined })])).toMatchObject({
      cpuMillicores: 100,
      memoryMi: 128,
      peakMemoryMi: 256,
      mostCpuMillicores: 500,
    });
  });

  it('counts the volumes, once for each copy of a database', () => {
    const volumes = [
      { name: 'data', mountPath: '/data', size: '2Gi' },
      { name: 'tmp', mountPath: '/tmp' },
    ];
    expect(needOf([app({ volumes, replicas: 3 })]).storageMi).toBe(3072);
    expect(
      needOf([app({ volumes, replicas: 3, workloadKind: 'StatefulSet' })])
        .storageMi,
    ).toBe(9216);
  });

  it('says which limit it passes, and passes none at the limit', () => {
    const need = {
      ...needOf([]),
      mostCpuMillicores: 4000,
      mostMemoryMi: 8192,
      storageMi: 20480,
    };
    const limits = DEFAULT_INSTANCE_LIMITS;
    expect(tooLarge(need, limits)).toBeNull();
    expect(tooLarge({ ...need, mostCpuMillicores: 4001 }, limits)).toContain(
      '4001m of CPU',
    );
    expect(tooLarge({ ...need, mostMemoryMi: 9216 }, limits)).toContain(
      '9Gi of memory, and a temporary instance is limited to 8Gi',
    );
    expect(tooLarge({ ...need, storageMi: 20481 }, limits)).toContain('20Gi');
  });
});

describe('room held for an instance being prepared', () => {
  const held: HeldRoom[] = [
    {
      id: 'i1',
      namespace: 'i-1',
      reserved: { cpuMillicores: 500, memoryMi: 1000 },
    },
  ];

  it('is taken once, running or not', () => {
    const steps = [
      undefined,
      { cpu: 200, memory: 400 },
      { cpu: 500, memory: 1000 },
      { cpu: 700, memory: 1500 },
    ];
    const taken = steps.map((running) => {
      const rest = outstanding(held, running ? { 'i-1': running } : {});
      return (running?.memory ?? 0) + rest.memory;
    });
    expect(taken).toEqual([1000, 1000, 1000, 1500]);
  });

  it('is not held against the instance itself, nor counted for one that reserved nothing', () => {
    expect(outstanding(held, {}, 'i1')).toEqual({ cpu: 0, memory: 0 });
    expect(outstanding([{ ...held[0], reserved: null }], {})).toEqual({
      cpu: 0,
      memory: 0,
    });
  });

  const room = {
    total: { cpu: 10_000, memory: 10_000 },
    used: { cpu: 0, memory: 7000 },
  };
  const need = { cpuMillicores: 100, peakMemoryMi: 2000 };

  it('leaves the usual tenth of the cluster free', () => {
    expect(hasRoom(room, { cpu: 0, memory: 0 }, need)).toBe(true);
    expect(hasRoom(room, { cpu: 0, memory: 1 }, need)).toBe(false);
  });

  it('is not given away because a server looks free', () => {
    expect(hasRoom(room, { cpu: 0, memory: 900 }, need, 'fits')).toBe(true);
    expect(hasRoom(room, { cpu: 0, memory: 1100 }, need, 'fits')).toBe(false);
  });
});

describe('an instance that has no room yet', () => {
  const apps = (...statuses: string[]) =>
    statuses.map((status) => ({ status }) as never);
  const at = (state: string, reserved: object = {}) =>
    ({ state, reserved }) as never;

  it('waits for room while an application of it does, whatever state it is in', () => {
    for (const state of ['preparing', 'ready', 'needs_check']) {
      expect(waitsForRoom(at(state), apps('running', 'waiting_for_room'))).toBe(
        true,
      );
      expect(waitsForRoom(at(state), apps('running', 'running'))).toBe(false);
    }
  });

  it('waits from the start when it was made for a server still to come', () => {
    const coming = { onNewServer: true };
    expect(waitsForRoom(at('requested', coming), [])).toBe(true);
    expect(waitsForRoom(at('requested'), [])).toBe(false);
    expect(waitsForRoom(at('preparing', coming), apps('running'))).toBe(false);
    expect(waitsForRoom(at('removing', coming), [])).toBe(false);
  });
});
