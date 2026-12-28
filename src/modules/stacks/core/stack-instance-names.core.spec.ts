import { COMPONENT_NAME_MAX } from './stack-components.core';
import {
  instanceNamespace,
  instanceSlug,
  newInstanceCode,
  partOf,
  placeOf,
} from './stack-instance-names.core';

const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const place = (componentName: string) => ({
  stackInstanceId: 'i1',
  componentName,
});

describe('the names inside a temporary instance', () => {
  it('names a component after itself and the instance', () => {
    expect(instanceSlug('web', 'ab12cd')).toBe('web-ab12cd');
    expect(instanceNamespace('shop', 'ab12cd')).toBe('i-shop-ab12cd');
  });

  it('keeps the longest component name whole', () => {
    const longest = 'c'.repeat(COMPONENT_NAME_MAX);
    expect(instanceSlug(longest, 'ab12cd')).toBe(`${longest}-ab12cd`);
  });

  it('cuts a longer one within the limit and keeps two of them apart', () => {
    const long = `${'c'.repeat(45)}-worker`;
    const one = instanceSlug(`${long}-one`, 'ab12cd');
    const two = instanceSlug(`${long}-two`, 'ab12cd');
    expect(one).not.toBe(two);
    expect(instanceSlug(`${long}-one`, 'ab12cd')).toBe(one);
    for (const slug of [one, two]) {
      expect(slug).toMatch(LABEL);
      expect(slug.length).toBeLessThanOrEqual(52);
      expect(slug.endsWith('-ab12cd')).toBe(true);
    }
    const space = instanceNamespace('s'.repeat(63), 'ab12cd');
    expect(space).toMatch(LABEL);
    expect(space.length).toBeLessThanOrEqual(63);
  });

  it('names what comes with a component after the component', () => {
    expect(partOf(place('web'), 'Main DB')).toEqual(place('web-main-db'));
    const deep = partOf(
      partOf(place('c'.repeat(40)), 'd'.repeat(40)),
      'e'.repeat(40),
    );
    expect(deep.componentName.length).toBeLessThanOrEqual(100);
  });

  it('makes codes that fit in a name', () => {
    for (let i = 0; i < 200; i++) {
      expect(newInstanceCode()).toMatch(/^[a-z0-9]{6}$/);
    }
  });

  it('finds no place for what is in a permanent space', () => {
    expect(placeOf(null)).toBeUndefined();
    expect(
      placeOf({ stackInstanceId: null, componentName: 'web' }),
    ).toBeUndefined();
    expect(placeOf(place('web'))).toEqual(place('web'));
  });
});
