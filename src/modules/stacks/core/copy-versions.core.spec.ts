import { KnownBuild, chooseVersions, isBranchName } from './copy-versions.core';
import type { StackSnapshot } from './stack-snapshot.core';

const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
const component = (label: string, more: object = {}) => ({
  applicationId: label,
  label,
  name: `named-${label}`,
  install: null,
  configuration: { sourceType: 'git_build' },
  image: {
    ref: `ghcr.io/acme/${label}:1`,
    digest: digest('a'),
    commitSha: null,
  },
  ...more,
});
const snapshot = {
  components: [
    component('api'),
    component('lost', {
      image: { ref: 'ghcr.io/acme/lost:1', digest: null, commitSha: null },
    }),
    component('proxy', {
      configuration: { sourceType: 'docker_image' },
      image: { ref: 'nginx:1.27', digest: digest('b'), commitSha: null },
    }),
    component('db', { install: 'i1' }),
  ],
  refused: [{ component: 'chart', field: null, reason: 'x' }],
} as unknown as StackSnapshot;
const build = (
  commitSha: string,
  imageDigest: string | null,
  applicationId = 'api',
) =>
  ({
    id: commitSha,
    applicationId,
    commitSha,
    imageRef: `ghcr.io/acme/${applicationId}:${commitSha.slice(0, 7)}`,
    imageDigest,
  }) as KnownBuild;

const SHA = '4f1c2e9'.padEnd(40, '0');
const builds = [
  build(SHA, digest('c')),
  build('4f1c2e8'.padEnd(40, '0'), null),
  build('9'.repeat(40), digest('d'), 'proxy'),
];
type Asked = Parameters<typeof chooseVersions>[1][number];
const ask = (from: Asked['from'], ref: string, name = 'api') => {
  const { versions, refused } = chooseVersions(
    snapshot,
    [{ component: name, from, ref }],
    builds,
  );
  return (
    versions.find((v) => v.component === name) ??
    refused.find((r) => r.component === name)?.reason
  );
};

describe('the version each component of a copy runs', () => {
  it('is the one running now, by its content, when nobody asks', () => {
    const { versions, refused } = chooseVersions(snapshot, []);
    expect(versions.map((v) => [v.component, v.from, v.image.ref])).toEqual([
      ['api', 'current', `ghcr.io/acme/api:1@${digest('a')}`],
      ['proxy', 'current', `nginx:1.27@${digest('b')}`],
      ['db', 'current', `ghcr.io/acme/db:1@${digest('a')}`],
    ]);
    expect(refused).toEqual([
      expect.objectContaining({ component: 'lost', field: 'version' }),
    ]);
  });

  it('can be chosen for the one whose content is not known', () => {
    const { refused } = chooseVersions(snapshot, [
      { component: 'lost', from: 'branch', ref: 'main' },
    ]);
    expect(refused).toEqual([]);
  });

  it('is ready when the commit was built, and to be built when not', () => {
    expect(ask('commit', '4F1C2E9')).toMatchObject({
      ref: SHA,
      image: { digest: digest('c') },
    });
    expect(ask('commit', '4f1c2e8')).toMatchObject({ image: null });
    expect(ask('commit', 'abcdef1')).toMatchObject({
      ref: 'abcdef1',
      image: null,
    });
    expect(ask('commit', '4f1c2e')).toMatch(/not a commit/);
    expect(ask('branch', 'feature/cart')).toMatchObject({ image: null });
    expect(ask('pull_request', '#12')).toMatchObject({
      ref: '12',
      image: null,
    });
    expect(ask('pull_request', '0')).toMatch(/number/);
    expect(ask('pull_request', '12; rm')).toMatch(/number/);
  });

  it('takes a tag and a branch of the same name for what each is', () => {
    const named = (from: 'branch' | 'tag', refType: 'branch' | 'tag' | null) =>
      chooseVersions(
        snapshot,
        [{ component: 'api', from, ref: 'v2' }],
        [{ ...build(SHA, digest('c')), branch: 'v2', refType }],
      ).versions.find((v) => v.component === 'api');
    expect(named('tag', 'tag')).toMatchObject({
      from: 'tag',
      ref: 'v2',
      image: { digest: digest('c') },
    });
    expect(named('tag', 'branch').image).toBeNull();
    expect(named('tag', null).image).toBeNull();
    expect(named('branch', 'tag').image).toBeNull();
    expect(ask('tag', '../v2')).toMatch(/not the name of a tag/);
  });

  it('is asked to be precise about a short commit two begin with', () => {
    const { refused } = chooseVersions(
      snapshot,
      [{ component: 'api', from: 'commit', ref: '1234567' }],
      [build('12345678', digest('c')), build('12345679', digest('c'))],
    );
    expect(refused.find((r) => r.component === 'api').reason).toMatch(
      /More than one commit/,
    );
  });

  it('takes an image only by digest, and only one of the component', () => {
    expect(ask('artifact', digest('c'))).toMatchObject({
      image: { ref: `ghcr.io/acme/api:4f1c2e9@${digest('c')}` },
    });
    expect(ask('artifact', digest('e'), 'proxy')).toMatchObject({
      image: { ref: `nginx@${digest('e')}` },
    });
    expect(ask('artifact', 'ghcr.io/acme/api:latest')).toMatch(/tag can move/);
    expect(ask('artifact', `evil.example/x@${digest('e')}`)).toMatch(
      /not one of this component/,
    );
  });

  it('is not chosen for what comes from the catalog or has no repository', () => {
    expect(ask('branch', 'main', 'db')).toMatch(/comes from the catalog/);
    expect(ask('branch', 'main', 'proxy')).toMatch(
      /not built from a repository/,
    );
  });

  it('is given once, to a component there is', () => {
    const { refused } = chooseVersions(snapshot, [
      { component: 'api', from: 'branch', ref: 'a' },
      { component: 'named-api', from: 'branch', ref: 'b' },
      { component: 'nobody', from: 'branch', ref: 'b' },
      { component: 'chart', from: 'branch', ref: 'b' },
      { component: 'lost', from: 'branch', ref: 'b' },
    ]);
    expect(refused.map((r) => r.component)).toEqual(['api', 'nobody']);
  });

  it('knows the name of a branch from a command', () => {
    expect(['main', 'feat/x-1', 'v1.2'].every(isBranchName)).toBe(true);
    expect(
      [
        '-x',
        'a..b',
        'a b',
        'a;b',
        '/a',
        'a/',
        'x.lock',
        '',
        '@',
        'a\nb',
        '$(x)',
      ].some(isBranchName),
    ).toBe(false);
  });
});
