jest.mock('@kubernetes/client-node', () => ({}));

import { BuildJobService } from './build-job.service';

const nameOf = BuildJobService.prototype.buildJobName;
const ONE = '3f2a1b4c-1111-4222-8333-444455556666';
const TWO = '9d8c7b6a-1111-4222-8333-444455556666';
const SHA = 'abcdef0123456789';

describe('the name of a build job', () => {
  it('is its own for every build of the same commit', () => {
    expect(nameOf('api', ONE, SHA)).not.toBe(nameOf('api', TWO, SHA));
    expect(nameOf('api', ONE, SHA)).toBe(nameOf('api', ONE, SHA));
  });

  it('keeps the build and the retry apart however long the repository is called', () => {
    const long =
      'a-very-long-repository-name-that-goes-on-and-on-and-on-and-on';
    const names = [
      nameOf(long, ONE, SHA),
      nameOf(long, TWO, SHA),
      nameOf(long, ONE, SHA, '-m1x2y3z4'),
    ];
    expect(new Set(names).size).toBe(3);
    for (const name of [
      ...names,
      nameOf('Web.App_', ONE),
      nameOf('x'.repeat(32), ONE, SHA),
    ]) {
      expect(name.length).toBeLessThanOrEqual(63);
      expect(name).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
    }
  });
});
