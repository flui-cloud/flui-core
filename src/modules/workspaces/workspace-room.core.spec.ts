import {
  ServerRoom,
  neighbours,
  promisedOn,
  roomFor,
  takesNew,
} from './workspace-room.core';

/** As measured on real servers of 4 and 8 GB with the memory protection on. */
const small: ServerRoom = {
  name: 'small',
  totalMi: 3_814,
  allocatable: { memory: 1_958, cpu: 2_000 },
  requested: { memory: 652, cpu: 490 },
  freeMi: 2_104,
  promisedMi: 0,
  growthMi: 0,
  short: false,
};
const medium: ServerRoom = {
  name: 'medium',
  totalMi: 7_745,
  allocatable: { memory: 4_993, cpu: 4_000 },
  requested: { memory: 652, cpu: 490 },
  freeMi: 5_145,
  promisedMi: 0,
  growthMi: 0,
  short: false,
};

const on = (...servers: string[]) => ({ fits: true, servers });
const no = (reason: string) => ({ fits: false, reason });

describe('Which servers have room for a Workspace', () => {
  it('goes by what it may use, not by what it reserves', () => {
    expect(roomFor('small', [small])).toEqual(on('small'));
    expect(roomFor('medium', [small])).toEqual(no('too_big'));
    expect(roomFor('large', [small])).toEqual(no('too_big'));
    expect(roomFor('medium', [medium])).toEqual(on('medium'));
    expect(roomFor('large', [medium])).toEqual(no('too_big'));
  });

  it('names only the servers that can take it', () => {
    expect(roomFor('small', [small, medium])).toEqual(on('small', 'medium'));
    expect(roomFor('medium', [small, medium])).toEqual(on('medium'));
  });

  it('keeps the server above the point where it gives up applications', () => {
    const at = (freeMi: number) => roomFor('small', [{ ...small, freeMi }]);
    expect(at(1_280 + 300)).toEqual(on('small'));
    expect(at(1_280 + 299)).toEqual(no('not_now'));
  });

  it('counts what the other Workspaces there may still use, once', () => {
    const beside = (promisedMi: number, usedMi: number) =>
      roomFor('small', [
        {
          ...medium,
          freeMi: 5_145 - usedMi,
          promisedMi,
          growthMi: promisedMi - usedMi,
        },
      ]);
    expect(beside(1_280, 0)).toEqual(on('medium'));
    expect(beside(1_280, 1_200)).toEqual(on('medium'));
    expect(beside(3_072, 0)).toEqual(on('medium'));
    expect(beside(3_700, 0)).toEqual(no('not_now'));
    expect(beside(3_840, 3_840)).toEqual(no('not_now'));
  });

  it('waits for a server that has just run short of memory', () => {
    expect(roomFor('small', [{ ...small, short: true }])).toEqual(
      no('not_now'),
    );
    expect(roomFor('small', [{ ...small, short: true }, medium])).toEqual(
      on('medium'),
    );
  });

  it('looks at the processor that is reserved too', () => {
    expect(
      roomFor('small', [{ ...small, requested: { memory: 652, cpu: 1_990 } }]),
    ).toEqual(no('not_now'));
  });

  it('goes by the size of the server when it does not report', () => {
    expect(roomFor('small', [{ ...small, freeMi: null }])).toEqual(on('small'));
    expect(
      roomFor('small', [
        { ...small, freeMi: null, requested: { memory: 900, cpu: 490 } },
      ]),
    ).toEqual(no('not_now'));
    expect(roomFor('large', [{ ...small, freeMi: null }])).toEqual(
      no('too_big'),
    );
  });

  it('does not call a Workspace too big when no server could be read', () => {
    expect(roomFor('small', [])).toEqual(no('not_now'));
  });
});

describe('What the other Workspaces of a server may grow to', () => {
  const template = {
    containers: [{ resources: { limits: { memory: '1280Mi' } } }],
  };
  const pod = (namespace: string, nodeName?: string, phase = 'Running') =>
    ({
      metadata: { namespace },
      spec: { nodeName, ...template },
      status: { phase },
    }) as never;
  const machine = (namespace: string, replicas = 1) =>
    ({
      metadata: { namespace },
      spec: { replicas, template: { spec: template } },
    }) as never;
  const none = new Map<string, number>();

  it('leaves out itself, the other servers and what has ended', () => {
    const others = neighbours(
      [
        pod('mine', 'a'),
        pod('one', 'a'),
        pod('two', 'b'),
        pod('three', 'a', 'Succeeded'),
      ],
      [machine('mine'), machine('one'), machine('off', 0)],
      'mine',
    );
    expect(promisedOn('a', others, none).promisedMi).toBe(1_280);
  });

  it('counts one that was just asked for, on every server', () => {
    const others = neighbours([], [machine('one')], 'mine');
    expect(promisedOn('a', others, none).promisedMi).toBe(1_280);
    expect(promisedOn('b', others, none).promisedMi).toBe(1_280);
  });

  it('takes away what they use already', () => {
    const others = neighbours([pod('one', 'a')], [], 'mine');
    expect(promisedOn('a', others, new Map([['one', 1_200]]))).toEqual({
      promisedMi: 1_280,
      growthMi: 80,
    });
  });
});

describe('Which servers take something new', () => {
  it('are those neither cordoned nor kept for something else', () => {
    const taint = (effect: string) =>
      takesNew({ spec: { taints: [{ key: 'k', effect }] } });
    expect(takesNew({ spec: {} })).toBe(true);
    expect(takesNew({ spec: { unschedulable: true } })).toBe(false);
    expect(taint('NoSchedule')).toBe(false);
    expect(taint('PreferNoSchedule')).toBe(true);
  });
});
