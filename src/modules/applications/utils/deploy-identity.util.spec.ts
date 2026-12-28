import {
  DeployIdentity,
  repositoryNameIn,
  resolveDeployTarget,
  undecidedTargetMessage,
} from './deploy-identity.util';

const app = (id: string, more: object = {}) => ({
  id,
  slug: id,
  name: 'api',
  projectId: 'p1',
  stackInstanceId: null as string | null,
  componentName: null as string | null,
  sourceConfig: {
    type: 'git_build',
    repositoryId: 'repo-1',
    branch: 'main',
  } as never,
  ...more,
});
const inInstance = (id: string, instance: string, component = 'api') =>
  app(id, { stackInstanceId: instance, componentName: component });

const main: DeployIdentity = {
  repositoryId: 'repo-1',
  branch: 'main',
  name: 'api',
  projectId: 'p1',
};
const inside = (stackInstanceId: string, more: Partial<DeployIdentity> = {}) =>
  resolveDeployTarget(
    [app('permanent'), inInstance('a', 'i-a'), inInstance('b', 'i-b')],
    { ...main, ...more, place: { stackInstanceId, componentName: 'api' } },
  );

describe('the same repository, branch and name in a project and in its temporary instances', () => {
  it.each([
    ['naming the project', main],
    ['naming none', { ...main, projectId: undefined }],
  ])('a normal deploy %s never sees an instance', (_how, identity) => {
    expect(
      resolveDeployTarget(
        [inInstance('a', 'i-a'), app('permanent'), inInstance('b', 'i-b')],
        identity,
      ),
    ).toEqual({ app: app('permanent'), undecided: [], elsewhere: [] });
    expect(resolveDeployTarget([inInstance('a', 'i-a')], identity)).toEqual({
      app: null,
      undecided: [],
      elsewhere: [],
    });
  });

  it('a deploy for an instance only finds its own', () => {
    expect(inside('i-a').app?.id).toBe('a');
    expect(inside('i-b').app?.id).toBe('b');
    expect(inside('i-c')).toEqual({ app: null, undecided: [], elsewhere: [] });
  });

  it('a component keeps its application when it changes branch', () => {
    expect(inside('i-a', { branch: 'feature' }).app?.id).toBe('a');
  });

  it('a component keeps its application whoever connected the repository', () => {
    expect(inside('i-a', { repositoryId: 'repo-of-bob' }).app?.id).toBe('a');
  });

  it('two components from the same repository and branch stay two', () => {
    const apps = [
      inInstance('one', 'i-a', 'api'),
      inInstance('two', 'i-a', 'worker'),
    ];
    const place = { stackInstanceId: 'i-a', componentName: 'worker' };
    expect(resolveDeployTarget(apps, { ...main, place }).app?.id).toBe('two');
  });
});

describe('two of the same repository, branch and name in one project', () => {
  const newest = app('api-copy');
  const older = app('api');
  const both = [newest, older];

  it.each([
    ['naming the project', main],
    ['naming none', { ...main, projectId: undefined }],
  ])('asks which one, %s', (_how, identity) => {
    expect(resolveDeployTarget(both, identity)).toEqual({
      app: null,
      undecided: both,
      elsewhere: [],
      sharingProject: true,
    });
  });

  it.each(['api', 'api-copy'])(
    'updates the one whose slug is given: %s',
    (slug) => {
      const identity = { ...main, name: slug, releaseName: slug };
      expect(resolveDeployTarget(both, identity).app?.id).toBe(slug);
    },
  );

  it('is told the slug only among applications a name does not tell apart', () => {
    const identity = { ...main, name: 'api-1', releaseName: 'api-1' };
    expect(resolveDeployTarget([app('api-1')], identity).app).toBeNull();
    const other = app('api-1', { projectId: 'p2' });
    expect(resolveDeployTarget([other, older], identity).app).toBeNull();
  });

  it('says how to choose', () => {
    const readable = both.map(({ slug }) => ({
      slug,
      project: { name: 'Shop' },
    }));
    const asked = { projectNamed: true, sharingProject: true };
    expect(undecidedTargetMessage('api', { readable, hidden: 0 }, asked)).toBe(
      '"api" runs from this repository and branch as more than one application: ' +
        'api-copy in project "Shop", api in project "Shop". Say which one to update by ' +
        'giving its slug as the release name, for example: flui deploy --name api-copy.',
    );
    expect(
      undecidedTargetMessage('api', { readable: [], hidden: 2 }, asked),
    ).not.toContain('--name');
  });
});

it.each([
  ['https://github.com/acme/api.git', 'acme/api'],
  ['https://github.com/acme/api', 'acme/api'],
  ['git@github.com:acme/api.git', 'acme/api'],
  ['', undefined],
  [undefined, undefined],
])('reads the repository in %p', (url, name) => {
  expect(repositoryNameIn(url)).toBe(name);
});
