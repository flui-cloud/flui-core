import {
  COMPONENT_NAME,
  nameComponents,
  toComponentName,
  unitsOf,
} from './stack-components.core';

const app = (id: string, over: object = {}) => ({
  id,
  name: id,
  slug: id,
  ...over,
});
const part = (id: string, install: string, name: string) =>
  app(id, {
    metadata: { catalogInstallId: install },
    labels: { 'flui.cloud/composed-component': name },
  });
const installs = new Map([
  ['i1', { id: 'i1', displayName: 'Nextcloud (team)' }],
]);
const none = () => undefined;

describe('unitsOf', () => {
  it('makes one component of an install and one of each other application', () => {
    const units = unitsOf(
      [part('web', 'i1', 'web'), app('api'), part('db', 'i1', 'db')],
      installs,
    );
    expect(units.map((u) => [u.install?.id, u.apps.map((a) => a.id)])).toEqual([
      ['i1', ['web', 'db']],
      [undefined, ['api']],
    ]);
  });

  it('leaves the applications of a removed install on their own', () => {
    const units = unitsOf(
      [part('a', 'gone', 'a'), part('b', 'gone', 'b')],
      installs,
    );
    expect(units).toHaveLength(2);
  });
});

describe('nameComponents', () => {
  const names = (result: ReturnType<typeof nameComponents>) =>
    result.components.map((c) => [c.name, [...c.appNames.values()]]);

  it('names an install and each of its applications after it', () => {
    const units = unitsOf(
      [part('web', 'i1', 'web'), part('db', 'i1', 'db'), app('api')],
      installs,
    );
    expect(names(nameComponents(units, none))).toEqual([
      ['nextcloud-team', ['nextcloud-team-web', 'nextcloud-team-db']],
      ['api', ['api']],
    ]);
  });

  it('keeps a name that was asked for and moves its own out of the way', () => {
    const units = unitsOf([app('api'), app('other')], installs);
    const result = nameComponents(units, (u) =>
      u.apps[0].id === 'other' ? 'api' : null,
    );
    expect(names(result)).toEqual([
      ['api-2', ['api-2']],
      ['api', ['api']],
    ]);
  });

  it('says which name was asked for twice', () => {
    const units = unitsOf([app('a'), app('b')], installs);
    expect(nameComponents(units, () => 'web').clash).toBe('web');
  });

  it('keeps component names apart from the shared dependencies', () => {
    const units = unitsOf([app('mail')], installs);
    expect(names(nameComponents(units, none, ['mail']))).toEqual([
      ['mail-2', ['mail-2']],
    ]);
  });

  it('tells two parts of an install apart even without their part names', () => {
    const bare = (id: string) =>
      app(id, { metadata: { catalogInstallId: 'i1' } });
    const [first] = nameComponents(
      unitsOf([bare('one'), bare('two')], installs),
      none,
    ).components;
    expect(new Set(first.appNames.values()).size).toBe(2);
  });
});

describe('toComponentName', () => {
  it.each(['Città & Co.', '---', 'x'.repeat(39) + ' y', 'API'])(
    'turns %s into a usable name',
    (text) => {
      const name = toComponentName(text);
      expect(name).toMatch(COMPONENT_NAME);
      expect(name.length).toBeLessThanOrEqual(40);
    },
  );
});
