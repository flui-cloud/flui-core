import { ApplicationStatus } from '../enums/application-status.enum';
import {
  automaticReleaseRefusal,
  isFirstRelease,
  isOlderBuild,
  isOvertaken,
  originOf,
} from './release-gate.core';

describe('whether an application was ever released', () => {
  it.each([
    [ApplicationStatus.AWAITING_BUILD, null, true],
    [ApplicationStatus.FAILED, null, true],
    [ApplicationStatus.FAILED, new Date(), false],
    [ApplicationStatus.AWAITING_BUILD, new Date(), false],
    [ApplicationStatus.RUNNING, null, false],
    [ApplicationStatus.STOPPED, null, false],
  ])('%s with a release date of %s: %s', (status, lastDeployedAt, first) => {
    expect(isFirstRelease({ status, lastDeployedAt })).toBe(first);
  });
});

describe('which build is older', () => {
  it('compares runs as numbers, not as text', () => {
    expect(isOlderBuild({ runId: '99' }, { runId: '100' })).toBe(true);
    expect(isOlderBuild({ runId: '100' }, { runId: '99' })).toBe(false);
  });

  it('says nothing about a run it cannot place', () => {
    expect(isOlderBuild({ runId: 'abc' }, { runId: '100' })).toBe(false);
    expect(isOlderBuild({ runId: '1' }, null)).toBe(false);
  });
});

describe('releasing without being asked', () => {
  const live = {
    status: ApplicationStatus.RUNNING,
    lastDeployedAt: new Date(),
    deployOnPush: true,
  };
  const build = { runId: '10', event: 'push', headBranch: 'main' };
  const ask = (more: object = {}) =>
    automaticReleaseRefusal({
      app: live,
      requested: false,
      build,
      branch: 'main',
      newest: null,
      ...more,
    });

  it('is allowed to the newest build of the followed branch', () => {
    expect(ask()).toBeNull();
    expect(ask({ newest: { runId: '9' } })).toBeNull();
  });

  it('is refused to a pull request, even as a first release', () => {
    const app = {
      ...live,
      status: ApplicationStatus.AWAITING_BUILD,
      lastDeployedAt: null,
    };
    expect(ask({ app, build: { ...build, event: 'pull_request' } })).toContain(
      'pull request',
    );
  });

  it('is refused to an application of a temporary instance, unless asked for', () => {
    const app = { ...live, stackInstanceId: 'i1' };
    expect(ask({ app })).toContain('temporary instance');
    expect(ask({ app, requested: true })).toBeNull();
    expect(ask({ app: { ...live, stackInstanceId: null } })).toBeNull();
  });

  it('is refused to a stopped application', () => {
    expect(
      ask({ app: { ...live, status: ApplicationStatus.STOPPED } }),
    ).toContain('stopped');
  });

  it('names both builds when a later one came first', () => {
    expect(
      ask({
        build: { ...build, runNumber: 3 },
        newest: { runId: '11', runNumber: 4 },
      }),
    ).toContain('build #3, then build #4');
  });

  it('is refused while the application is being deleted, asked for or not', () => {
    const app = { ...live, status: ApplicationStatus.DELETING };
    expect(ask({ app, requested: true })).toContain('deleted');
  });
});

it('a release is overtaken only by a later one', () => {
  expect(isOvertaken(1, 2)).toBe(true);
  expect(isOvertaken(2, 2)).toBe(false);
  expect(isOvertaken(undefined, 2)).toBe(false);
});

it('knows an agent from the person it works for', () => {
  expect(originOf(undefined)).toBe('system');
  expect(originOf({ kind: 'agent' } as never)).toBe('agent');
  expect(originOf({ kind: 'user' } as never)).toBe('user');
});
