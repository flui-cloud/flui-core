import {
  holdsPeople,
  isOnlyForFlui,
  realCopiesIn,
} from './real-data-held.core';

const copy = (state: string, checked: object = {}) => ({
  state,
  databases: ['db'],
  copied: ['db'],
  checked,
});
const held = (real?: object, saved?: object) =>
  ({
    runs: [{ kind: 'copy' }],
    real,
    ...(saved ? { saved: { real: saved } } : {}),
  }) as never;
const DONE = { db: [{ component: 'api', step: 'anonymize' }] };

describe('what a temporary instance holds of the original', () => {
  it.each([
    ['none', held(), false],
    ['one with a step for each database', held(copy('ready', DONE)), false],
    ['one without', held(copy('ready')), true],
    ['one being prepared', held(copy('preparing', DONE)), true],
    ['one that was taken away', held(copy('cleared')), false],
    ['one in what was saved', held(undefined, copy('ready')), true],
  ])('of %s', (_what, data, people) => {
    expect(holdsPeople(data)).toBe(people);
  });

  it('is counted twice when it is saved too', () => {
    expect(realCopiesIn(held(copy('ready'), copy('ready', DONE)))).toHaveLength(
      2,
    );
    expect(isOnlyForFlui(held(copy('ready')))).toBe(false);
  });
});
