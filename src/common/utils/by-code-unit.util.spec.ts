import { byCodeUnit } from './by-code-unit.util';

describe('byCodeUnit', () => {
  it('orders as a plain sort does, whatever the language', () => {
    const words = ['b', 'B', 'a', '_', 'é', 'z', 'A', '10', '9', 'a', ''];
    expect([...words].sort(byCodeUnit)).toEqual([...words].sort());
  });
});
