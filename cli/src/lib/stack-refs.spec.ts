import { Stack } from './stack-client';
import {
  findApplicationId,
  findComponent,
  findSavedStack,
  findStack,
} from './stack-refs';

const stack = (
  id: string,
  name: string,
  saved: boolean,
  apps: string[][],
): Stack =>
  ({
    id,
    name,
    slug: name.toLowerCase(),
    saved,
    components: apps.map(([component, appId, appName]) => ({
      name: component,
      applications: [{ id: appId, name: appName, slug: `${appName}-${appId}` }],
    })),
  }) as Stack;

const STACKS = [
  stack('app:3', 'shop', false, [['shop', '3', 'shop']]),
  stack('s1', 'Shop', true, [
    ['front', '1', 'web'],
    ['back', '2', 'web'],
  ]),
];

describe('what a person types', () => {
  it('means the saved stack before an application of the same name', () => {
    expect(findStack(STACKS, 'shop').id).toBe('s1');
    expect(findStack(STACKS, 'app:3').id).toBe('app:3');
  });

  it('is refused by a command that changes a stack when nobody saved one', () => {
    expect(() => findSavedStack(STACKS, 'app:3')).toThrow(
      'flui stack create "shop" --app shop-3',
    );
  });

  it('finds an application by id, short name, name, or name in its stack', () => {
    expect(
      ['1', 'WEB-2', 'shop', 'back'].map((r) => findApplicationId(STACKS, r)),
    ).toEqual(['1', '2', '3', '2']);
  });

  it('asks for the short name when two applications share one', () => {
    expect(() => findApplicationId(STACKS, 'web')).toThrow('web-1, web-2');
  });

  it('asks which one when a name is an application of one component and the name of another', () => {
    const { components } = stack('s2', 'Swap', true, [
      ['web', '1', 'api'],
      ['api', '2', 'site'],
      ['jobs', '3', 'jobs'],
    ]);
    expect(() => findComponent(components, 'api')).toThrow(
      '"api" is an application and also what the stack calls another one. Use the short name: api-1, site-2',
    );
    expect(findComponent(components, 'site-2')?.name).toBe('api');
    expect(findComponent(components, 'jobs')?.name).toBe('jobs');
  });
});
