import {
  MovableApp,
  NodeMemory,
  appsToMove,
  memoryAfterRemoval,
  memoryState,
} from './memory-pressure.core';

const node = (name: string, usedMi: number): NodeMemory => ({
  name,
  usedMi,
  allocatableMi: 1000,
});

const app = (name: string, usedMi: number): MovableApp => ({
  namespace: 'guest',
  workload: name,
  app: name,
  usedMi,
});

describe('memoryState', () => {
  it('is calm while the fullest machine is below the threshold', () => {
    expect(memoryState([node('a', 790)], 80, [79, 79, 79])?.state).toBe('calm');
  });

  it('believes a full fleet only after three readings in a row', () => {
    const full = [node('a', 900), node('b', 850)];
    expect(memoryState(full, 80, [85])?.state).toBe('rising');
    expect(memoryState(full, 80, [85, 85, 70])?.state).toBe('rising');
    expect(memoryState(full, 80, [85, 84, 81])?.state).toBe('short');
  });

  it('is uneven only when the other machine has clear room', () => {
    const uneven = memoryState([node('a', 900), node('b', 300)], 80, []);
    expect(uneven?.state).toBe('uneven');
    expect(uneven?.fullest.name).toBe('a');
    expect(uneven?.emptiest.name).toBe('b');
    expect(memoryState([node('a', 900), node('b', 700)], 80, [])?.state).toBe(
      'rising',
    );
  });

  it('says nothing about a fleet nobody could read', () => {
    expect(memoryState([], 80, [90, 90, 90])).toBeNull();
  });
});

describe('appsToMove', () => {
  it('takes the ones that free the most, three at a time', () => {
    const chosen = appsToMove(
      [app('s', 10), app('l', 40), app('m', 30), app('xl', 50)],
      node('b', 100),
      80,
    );
    expect(chosen.map((a) => a.app)).toEqual(['xl', 'l', 'm']);
  });

  it('never fills the machine that receives them past the threshold', () => {
    const chosen = appsToMove(
      [app('big', 400), app('small', 100)],
      node('b', 650),
      80,
    );
    expect(chosen.map((a) => a.app)).toEqual(['small']);
  });
});

describe('memoryAfterRemoval', () => {
  it('lets a node go only with room left under the threshold', () => {
    expect(memoryAfterRemoval([node('a', 500)], [150], 80)).toEqual({
      fits: true,
      percent: 65,
      node: 'a',
    });
    expect(memoryAfterRemoval([node('a', 500)], [160], 80)?.fits).toBe(false);
  });

  it('spreads what moves over the machines that stay', () => {
    const after = memoryAfterRemoval(
      [node('a', 400), node('b', 300)],
      [200, 200],
      80,
    );
    expect(after).toEqual({ fits: true, percent: 60, node: 'a' });
  });

  it('has no answer when nothing stays', () => {
    expect(memoryAfterRemoval([], [100], 80)).toBeNull();
  });
});
